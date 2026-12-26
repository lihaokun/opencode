# 修正方案 — 单测里的裸 `TuiConfig` 访问器会构建真实 layer 并向仓库 `.opencode` 安装 SDK（#119）

- 状态：**评审轮修正已实施并本机验证，待复审 / CI**（首轮方案经用户确认 2026-12-07；评审轮四项决策经用户确认 2026-12-26）
- 日期：2026-12-07（首轮）/ 2026-12-26（评审轮，按 dev `7be2281680` 全量重写）
- 对应 issue：[#119](https://github.com/lihaokun/opencode/issues/119)
- workflow 路径：`docs/workflow.md` §7 bug-fix flow；修复分类：测试基建 + 测试用例，不改产品代码、不改任何预算

## 第一部分：现象与复现

**现象**：`unit (linux 2/3)`，run [47733095163](https://github.com/lihaokun/opencode/actions/runs/47733095163)（PR #82 分支 `fixes/issues-65-68-analysis`，head `87402638ae`）：`test/cli/tui/plugin-add.test.ts` 的 `adds tui plugin at runtime from spec` 超时（`[61738.71ms] this test timed out after 30000ms`），同文件第二个用例连带失败（`TuiPluginRuntime.init() called with a different working directory`——第一个用例超时后 `dispose()` 没跑完，模块级 `loaded`/`dir` 残留）。同分支此前 6 次 run、重跑（`081055bcef`）都绿。

**本机复现（分三段，每段都是实测不是推断）**：

1. **裸访问器会构建真实 layer，且带真实 cwd 时打到 `<repo>/.opencode`**。在 `packages/opencode` 下裸调 `TuiConfig.pluginOrigins()`：返回 `<repo>/.opencode/tui.json` 声明的 `tui-smoke.tsx`；对着记录请求的本地 registry 跑，`await TuiConfig.waitForDependencies()` 后 294ms 内出现 `GET /@opencode-ai%2fplugin`。给 `src/config/tui.ts` 临时加探针：`layer built dirs=["<repo>/.opencode", "~/.opencode"]`，`install called dir=<repo>/.opencode`。
2. **谁用真实 cwd 触发的**：给三个访问器加栈探针跑完整 shard，唯一一次 `get cwd=<repo>/packages/opencode` 的栈是 `test/cli/run/runtime.test.ts:183` → `runInteractiveMode` → `runInteractiveRuntime` → `resolveRunTuiConfig` → `runtime.boot.ts:91 loadConfig()` → `TuiConfig.get()`。该文件没有 spy `TuiConfig.get`（同目录的 `runtime.boot.test.ts` 有）。
3. **runtime 是进程级记忆化的**：`makeRuntime`（`packages/core/src/effect/runtime.ts`）把 `ManagedRuntime` 缓存在模块变量里；bun test 把一个 shard 的全部文件跑在**同一个进程**（两个测试文件模块加载时打印的 `process.pid` 相同）。所以 shard 里任何一个用真实 cwd 的裸调用，会把 layer 的目录集/安装 fiber 固定给之后所有 TUI 测试用。

**未能本机复现的部分（如实记录）**：CI 上那 61.7s 的精确时序。原因：`<repo>/.opencode/node_modules` 在 CI 是干净 checkout 必然缺失，冷 npm 缓存下 reify 要 79.6s（issue 作者实测；我这边 `<repo>/.opencode/node_modules` 存在时 `Npm.install` 走 "已安装" 分支不出网）；而我把本机变冷后，fork 出去的安装 fiber 在进程退出前还没跑到网络请求。机制与 #117 相同（reify 的 CPU/IO 落在测试进程主线程），只是安装目标换成了 `<repo>/.opencode`。

**评审轮补充的复现（2026-12-26，在 PR head `ea5b391990` 的隔离 worktree 上）**：reviewer 指出守卫漏报/误报，逐条实测全部成立——

| 突变（喂给原守卫的 `assertIsolated`）                            | 原守卫                                         | 应然              |
| ---------------------------------------------------------------- | ---------------------------------------------- | ----------------- |
| `runtime.test.ts` 把 `spyOn(TuiConfig,"get")` 注释掉             | 通过                                           | RED               |
| `plugin-add.test.ts` `plugin_origins: undefined` / 注释掉        | 通过                                           | RED               |
| 单引号 `spyOn(TuiConfig, 'get')`                                 | 报 `runtime.test.ts:188`                       | 通过              |
| `plugin-loader.test.ts:502` 的 `init`（顶层 helper `load()` 内） | `bodyAround` 把 L101–L582（482 行）划成一块    | helper 自成作用域 |
| `runtime.boot.test.ts` 删光全部 `spyOn(TuiConfig,"get")`         | 通过（该文件 0 个 `runInteractive*Mode` 调用） | RED               |
| 直接裸调 `TuiConfig.get()` / 删掉 `waitForDependencies` spy      | 无规则                                         | RED               |

## 第二部分：根因

**产品侧根因**：单元测试通过**裸模块级访问器**（`TuiConfig.get/pluginOrigins/waitForDependencies`）使用 `TuiConfig`，而裸访问器的实现是 `makeRuntime` 的惰性 `ManagedRuntime`——首次调用即用**当时的 `process.cwd()`** 构建真实 `TuiConfig.node` layer。该 layer 的 `loadState` 从 cwd 向上找 `.opencode`，再对通过 `ConfigPlugin.pluginFileUnder(dir, pluginOrigins)` 门控的目录各 forkScoped 一次 `npm.install(dir, { add: "@opencode-ai/plugin" })`（`src/config/tui.ts:229`、`:244-261`；门控是 #82 加的，与 server 侧同一谓词）。在仓库里跑测试，cwd 向上必命中 `<repo>/.opencode`，其 tracked `tui.json` 声明了 `./plugins/tui-smoke.tsx`——是文件插件且落在该目录下，`pluginFileUnder` 为真，安装照常 fork。

两条暴露路径：

1. **真实 cwd 的裸调用**：`test/cli/run/runtime.test.ts` 没隔离 `TuiConfig.get` → 构建 layer → fork 安装到 `<repo>/.opencode`，并把 runtime 记忆化。
2. **漏传 `plugin_origins` 的 `init()`**：`src/plugin/tui/runtime.ts:1088` 的 `config.plugin_origins ?? (await TuiConfig.pluginOrigins())` 走 `??` 分支。首轮实测是 **4 处**（`plugin-add` ×2、`plugin-install` ×1、`plugin-toggle` ×1），**不是 issue 表格里的 10 处**——`plugin-lifecycle` 的 4 处都经 `mockTuiRuntime()`（fixture 构造 `plugin_origins`），`plugin-loader` 的 2 处经 `mkConfig()`（显式带 `plugin_origins`）。这 4 处的 cwd 都已被 spy 到 tmpdir，单独跑不会打到仓库；它们的问题是**消费**路径 1 记忆化的 runtime（拿到仓库的 origins 与安装 fiber）。

**访问器与安装 fiber 的关系（评审轮修正）**：layer 构建时 fork 的安装 fiber 只有 `waitForDependencies()` 会 join（`src/config/tui.ts:266-268`）；`get()`/`pluginOrigins()` 只是返回已算好的数据，**不**等待安装。但三者共享同一个记忆化 runtime——任何一个裸调用都会把 layer 固定下来，后台安装照跑并争用主线程。

**为什么现在才出现**：路径 1 的安装目标是否出网取决于 `<repo>/.opencode/node_modules` 是否存在；CI 干净 checkout 必然不存在。`runtime.test.ts` 与 `plugin-add.test.ts` 是否同 shard 取决于 bun 的文件哈希分片，PR #82 分支的文件集合把它们分到了同一个 2/3。

**症状 vs 根因**：issue 的 A/B（"冷 runner 超时"）与链路第 4 步（"从 `packages/opencode` 向上走"）方向正确，但把"裸调"归到了 `plugin-add` 自己的 `??` 分支——那里 cwd 已是 tmpdir；真实 cwd 的裸调用来自 `runtime.test.ts`。

**守卫侧根因（评审轮）**：首轮守卫用「正则子串 + 按行缩进定界」近似「可执行调用点的作用域」，这个近似在四个维度都不封闭——**可执行 vs 注释**、**值有效性**（`undefined`/注释掉）、**作用域真实边界**（顶层 helper、嵌套 describe、hook）、**入口全集**（boot 路径不止 `runInteractiveMode`）。四条规则（INIT/WAIT/BOOT/BARE）与作用域解析都改为 TypeScript 语法树（`typescript` 已是 `packages/opencode` 的 catalog 依赖，5.8.2）。

## 第三部分：参考实现对照

非算法修正。内部参考：`test/cli/run/runtime.boot.test.ts`（对 `TuiConfig.get` 做 `spyOn`，从不构建真实 layer）和 `test/fixture/tui-runtime.ts` 的 `mockTuiRuntime()`（显式构造 `plugin_origins` + spy `waitForDependencies`）。`test/config/tui.test.ts` 是**合法**构建真实 layer 的范例：每次经 `Layer.provide(Layer.succeed(CurrentWorkingDirectory, directory))` 给自己的 cwd，且 `Npm.node` 换成 `NpmTest.recording`（#82 起的形状）——守卫把它列为唯一白名单。core 包的 `test/preload.ts`（#47222）用环境变量而不是 preload 级 spy 隔离 npm 行为。

## 第四部分：修复方案

全部在测试侧，不改产品代码：

1. **`test/cli/run/runtime.test.ts:186`**：调用 `runInteractiveMode` 前 `spyOn(TuiConfig, "get").mockResolvedValue(createTuiResolvedConfig())`（与 `runtime.boot.test.ts` 同款，返回一份真实形状的默认配置，不改变被测行为）。
2. **fixture 默认值（评审轮，建议项 1）**：`test/fixture/tui-runtime.ts:31` 的 `createTuiResolvedConfig` 改为 `plugin_origins: input.plugin_origins ?? []`。核对了全仓 32 处调用点：26 处已显式传数组，6 处省略（全是 footer/boot/runtime 的 keybind/diff_style 测试，不碰插件），**0 处依赖 `undefined` 触发回落**。`runtime.ts:1088` 的 `??` 分支对 `[]` 与 `undefined` 分别走「不回落」与「回落」，语义从「靠调用点记得传」变成「默认安全」。首轮那 4 处显式 `plugin_origins: []` 保留——它们是 #119 的直接修复，也方便读者。
3. **`plugin-loader.test.ts:785`（评审轮，建议项 2）**：`initializes external tui plugins in config order` 是全仓 32 处 `init()` 中唯一没有 `spyOn(TuiConfig, "waitForDependencies")` 的用例，补上（`finally` 里 `wait.mockRestore()`）。它此前没暴露是因为 `init` 把 `wait` 交给 `PluginLoader.loadExternal`，只有**文件插件预导入失败且可重试**时才调（`src/plugin/loader.ts:215-235`）；该用例的 `.ts` 插件正常加载，`wait` 从未执行。
4. **守卫重写为 TypeScript AST**（`test/cli/tui/tui-config-isolation.test.ts`，评审轮阻断项 1+2）：
   - **调用点识别**：语法树上的 `CallExpression`，按 callee 文本匹配。注释、字符串天然不参与；单双引号在 AST 里都是 `StringLiteral`。
   - **四条规则**：

     | 规则 | 调用点                                                                                        | 守卫（须在作用域内）                                                                                                                                                                                                                       |
     | ---- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
     | INIT | `TuiPluginRuntime.init(...)`                                                                  | init 的 `config` 实参由 fixture 构造：内联 `createTuiResolvedConfig(...)`/`mockTuiRuntime(...)`，或绑定到它们的变量（`const config = f()`、`const { config } = f()`、`mock.config`），或 body 内调用 fixture 的本地 helper（`mkConfig()`） |
     | WAIT | `TuiPluginRuntime.init` / `addPlugin`                                                         | `spyOn(TuiConfig, "waitForDependencies")` 或 `mockTuiRuntime(...)`（fixture 内含该 spy）                                                                                                                                                   |
     | BOOT | `runInteractiveMode` / `runInteractiveLocalMode` / `resolveRunTuiConfig` / `resolveDiffStyle` | `spyOn(TuiConfig, "get")`                                                                                                                                                                                                                  |
     | BARE | 直接调用 `TuiConfig.get()` / `.pluginOrigins()` / `.waitForDependencies()`                    | 无——一律报错，白名单文件除外（`spyOn(TuiConfig, "get")` 的参数形态不是调用，天然不匹配）                                                                                                                                                   |

   - **作用域**：调用点所在 `test()/it()` 回调 → 各层 `describe()` 回调 + 该 describe 体内的 `before/after` hook。`describe` 回调内的嵌套 `test()` 回调被跳过，**兄弟用例不借 stub**；不在任何 test 内的调用点（顶层 helper）只看 helper 自身，**不能借调用者的 stub**。test 回调内 stub 须在调用点**之前**（源码序即执行序）；hook 与 describe 体总是先跑，不限位置。
   - **INIT 的绑定解析**：`config` 标识符解析到**同一作用域内、使用点之前**最近的同名声明（含对象解构），兄弟用例里的同名变量不算。
   - **扫描范围**：递归扫 `packages/opencode/test/**/*.test.ts(x)`（跳过 symlink 与 `node_modules`），白名单 `test/config/tui.test.ts`。
   - **发现性断言**：文件数 > 200；`cli/cmd/tui/attention.test.ts` 在集合内（证明递归到子目录）；INIT ≥ 32、WAIT ≥ 35、BOOT ≥ 6、BARE == 0；被覆盖文件清单精确等于 9 个（新增/删除覆盖文件须同步清单）；另有「fixture 总是填 `plugin_origins`」的行为断言钉住方案 2。

5. **不采用 issue 建议的 preload 级 `spyOn(TuiConfig, "pluginOrigins")`**：实测任何测试调用 `mock.restore()`（`runtime.test.ts`、`runtime.boot.test.ts` 的 `afterEach` 都会）会把 preload 装的 spy 一起还原，之后的裸调用重新打到 `<repo>/.opencode`（探针：`mock.restore()` 前 `[]`，之后 `[<repo>/.opencode/tui.json]`）。它给不了进程级保证，还会让人误以为有。
6. **不在本 PR 做**：(a) preload 设 `OPENCODE_DISABLE_PROJECT_CONFIG`（改变所有读项目配置的测试的行为，需单独评估）；(b) 产品侧让 `OPENCODE_PURE` 跳过 layer 内安装（行为变更，另开 fix 流程）；(c) 守卫对 `TuiConfig.Service.use(...)` 形态的规则（今天没有测试这样用，按 razor 原则不加）。

## 第五部分：正确性论证

- **根因消除**：方案 1 消除唯一一处真实 cwd 的裸 layer 构建（首轮 shard 全量探针：修后三个 shard 的裸调用数 4 → 0）；方案 2 让「`??` 回落」在 fixture 层默认不可达，方案 4 的 INIT 规则要求 init 的 config 来自 fixture；方案 3 + WAIT 规则让 `waitForDependencies` 的真实实现在所有 `init/addPlugin` 调用点不可达；BOOT 规则覆盖 `runtime.boot.ts` 的全部 4 个导出入口；BARE 规则堵住直接调用。
- **不变量保持**：被测代码路径不变——`resolveRunTuiConfig` 仍走 `loadConfig()`，只是拿到 spy 的配置；`TuiPluginRuntime.init` 仍执行完整注册流程，`plugin_origins: []` 与 `[]`（无外部插件）语义一致。fixture 其他字段不动，`plugin_origins` 显式传入时值不变。
- **守卫的可靠性（评审轮，替代首轮"按行定界够用"的论证）**：
  - **无漏报**：AST 上 `init`/`addPlugin`/boot 入口/裸访问器的每个 `CallExpression` 都被枚举（全树 32 + 3 + 6 + 0），每个都过四条规则；作用域由真实词法嵌套决定，注释/字符串不能伪造 stub。
  - **无误报**：hook 与 describe 体内的 stub、helper 自带的 stub、`beforeEach` 里的 spy、单引号、`config: mkConfig()`、`const { config } = mockTuiRuntime()`、`mock.config` 都被识别为合法（本机 12 pass + 合成对照 S1/S3 pass）。
  - **不借 stub**：兄弟 test 与"调用者有 spy 的 helper"两种借用形态都 RED（合成对照 S2/S4）。
  - **顺序敏感**：test 回调内 spy 在调用点之后 → RED（M8/M9）。
- **无回归**：方案 1+2 原型本机三个 shard 全量：1847+1241+1227 用例，除实验环境造成的 4 个外全绿；评审轮（方案 2+3+4）本机**单进程全量** 4470 pass / 0 fail / 28 skip（4499 用例、296 文件）。

## 第六部分：测试用例清单

| 类型                                                                                      | 用例                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 状态                               |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| 回归                                                                                      | `test/cli/tui/tui-config-isolation.test.ts`（AST 源码契约，12 用例：fixture 默认值断言 ×1、发现性断言 ×1、覆盖清单 ×1、按文件 ×9）                                                                                                                                                                                                                                                                                                                                                                                                                             | 已加（首轮按行版 → 评审轮 AST 版） |
| 新增（falsify，评审轮，全部在隔离 worktree 用 `cp → 改 → 跑 → cp 回` 做，还原后 12 pass） | **M1** `runtime.test.ts` spy 注释掉 → RED · **M2** 单引号 → PASS（正例）· **M3** `plugin_origins: undefined` 交给 fixture → PASS（fixture 强转 `[]`，正例）· **M4** init 的 config 改为裸对象字面量 → RED（仅 INIT）· **M5** 删 `plugin-loader.test.ts:785` wait spy → RED（仅 WAIT）· **M6** 删 `runtime.boot.test.ts` 第一个用例的 `get` spy → RED（仅 BOOT，兄弟用例的 spy 不借）· **M7** 加一行 `await TuiConfig.get()` → RED（BARE + 发现性 `BARE==0`）· **M8** wait spy 挪到 `init` 之后 → RED · **M9** `get` spy 挪到 `runInteractiveMode()` 之后 → RED | 已验证                             |
| 新增（合成对照）                                                                          | **S1** `beforeEach` 里的 spy → PASS · **S2** spy 只在兄弟用例 → RED · **S3** 顶层 helper 自带 stub、经 `beforeAll` 调用 → PASS · **S4** helper 无 stub、调用它的 test 有 → RED                                                                                                                                                                                                                                                                                                                                                                                 | 已验证（四个临时文件，验证后删除） |
| 新增（行为）                                                                              | 首轮：三个 shard 全量 + 临时探针，裸访问器调用 4 → 0，`<repo>/.opencode` 不再是安装目标。评审轮：单进程全量 4470 / 0 fail                                                                                                                                                                                                                                                                                                                                                                                                                                      | 已验证                             |

## 第七部分：代码更新清单

| 文件                                                          | 函数 / 行号                                                      | 改动概述                                                                                       | 状态           |
| ------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------- |
| `packages/opencode/test/cli/run/runtime.test.ts`              | `runInteractiveMode` 调用前（L184-186）                          | spy `TuiConfig.get` → `createTuiResolvedConfig()`                                              | 已改（首轮）   |
| `packages/opencode/test/cli/tui/plugin-add.test.ts`           | L37、L80                                                         | `createTuiResolvedConfig` 加 `plugin_origins: []`                                              | 已改（首轮）   |
| `packages/opencode/test/cli/tui/plugin-install.test.ts`       | L56                                                              | 同上                                                                                           | 已改（首轮）   |
| `packages/opencode/test/cli/tui/plugin-toggle.test.ts`        | L226                                                             | `createTuiResolvedConfig({ plugin_origins: [] })`                                              | 已改（首轮）   |
| `packages/opencode/test/fixture/tui-runtime.ts`               | `createTuiResolvedConfig`（L28-31）                              | `plugin_origins: input.plugin_origins ?? []` + 注释                                            | 已改（评审轮） |
| `packages/opencode/test/cli/tui/plugin-loader.test.ts`        | `initializes external tui plugins in config order`（L785、L806） | 补 `spyOn(TuiConfig, "waitForDependencies")` + `finally` 里 `mockRestore`                      | 已改（评审轮） |
| `packages/opencode/test/cli/tui/tui-config-isolation.test.ts` | 整文件                                                           | 93 行按行定界版 → 346 行 AST 版（四条规则 + 作用域/绑定解析 + 递归扫描 + 白名单 + 发现性断言） | 已改（评审轮） |

## 第八部分：文档更新清单

| 文档路径                                               | 要改什么                                                                                                                                                                                                       | 状态                                                                                    |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 本文件                                                 | 全量重写为 dev `7be2281680` 现状（评审轮）；修正：`pluginFileUnder` 门控、只有 `waitForDependencies()` join fiber、首轮守卫实际为 2 条规则（原文写 3 条）、行号、访问器与 fiber 关系；不再引用仓库外的本地文件 | 已改（本 commit）                                                                       |
| `docs/devlog/2026-12-07-tui-test-real-config-layer.md` | 行数统计、守卫描述、评审轮度量                                                                                                                                                                                 | 已改（本 commit）                                                                       |
| `AGENTS.md`                                            | 无需改（守卫代码已按其风格：`const`、函数式数组方法、`Bun.file()`、无不必要解构）                                                                                                                              | 无                                                                                      |
| issue #119                                             | 回复：裸调用归因修正（4 处而非 10 处；真实 cwd 来自 `runtime.test.ts`）+ preload spy 守卫被 `mock.restore()` 还原的证据 + 修复                                                                                 | 已发（[评论](https://github.com/lihaokun/opencode/issues/119#issuecomment-7475070819)） |
| `test/config/tui.test.ts`                              | 不改；它是守卫白名单的合法真实 layer 测试（#82 起经 `NpmTest.recording`）                                                                                                                                      | 无                                                                                      |

**后续候选（另开 issue）**：(Q1) 产品侧 `Flag.OPENCODE_PURE` 时 `TuiConfig` layer 跳过 `npm.install`；(Q2) 服务端 `Config` layer 的同构暴露面（issue 已注明另议）；(Q3) harness 层给单测进程一个"仓库外"的默认 cwd，让"向上找到 `<repo>/.opencode`"在测试里结构上不可能。

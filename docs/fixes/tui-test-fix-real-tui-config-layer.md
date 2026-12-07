# 修正方案 — 单测里的裸 `TuiConfig` 访问器会构建真实 layer 并向仓库 `.opencode` 安装 SDK（#119）

- 状态：**已实施并本机验证，待 CI**（方案经用户确认 2026-12-07）
- 日期：2026-12-07
- 对应 issue：[#119](https://github.com/lihaokun/opencode/issues/119)
- workflow 路径：`docs/workflow.md` §7 bug-fix flow；修复分类：测试基建 + 测试用例，不改产品代码、不改任何预算

## 第一部分：现象与复现

**现象**：`unit (linux 2/3)`，run [47733095163](https://github.com/lihaokun/opencode/actions/runs/47733095163)（PR #82 分支 `fixes/issues-65-68-analysis`，head `87402638ae`）：`test/cli/tui/plugin-add.test.ts` 的 `adds tui plugin at runtime from spec` 超时（`[61738.71ms] this test timed out after 30000ms`），同文件第二个用例连带失败（`TuiPluginRuntime.init() called with a different working directory`——第一个用例超时后 `dispose()` 没跑完，模块级 `loaded`/`dir` 残留）。同分支此前 6 次 run、重跑（`081055bcef`）都绿。

**本机复现（分三段，每段都是实测不是推断）**：

1. **裸访问器会构建真实 layer，且带真实 cwd 时打到 `<repo>/.opencode`**。在 `packages/opencode` 下裸调 `TuiConfig.pluginOrigins()`：返回 `<repo>/.opencode/tui.json` 声明的 `tui-smoke.tsx`；对着记录请求的本地 registry 跑，`await TuiConfig.waitForDependencies()` 后 294ms 内出现 `GET /@opencode-ai%2fplugin`。给 `src/config/tui.ts` 临时加探针：`layer built dirs=["<repo>/.opencode", "~/.opencode"]`，`install called dir=<repo>/.opencode`。
2. **谁用真实 cwd 触发的**：给三个访问器加栈探针跑完整 shard，唯一一次 `get cwd=<repo>/packages/opencode` 的栈是 `test/cli/run/runtime.test.ts:183` → `runInteractiveMode` → `runInteractiveRuntime` → `resolveRunTuiConfig` → `runtime.boot.ts:91 loadConfig()` → `TuiConfig.get()`。该文件没有 spy `TuiConfig.get`（同目录的 `runtime.boot.test.ts` 有）。
3. **runtime 是进程级记忆化的**：`makeRuntime`（`packages/core/src/effect/runtime.ts`）把 `ManagedRuntime` 缓存在模块变量里；bun test 把一个 shard 的全部文件跑在**同一个进程**（两个测试文件模块加载时打印的 `process.pid` 相同）。所以 shard 里任何一个用真实 cwd 的裸调用，会把 layer 的目录集/安装 fiber 固定给之后所有 TUI 测试用。

**未能本机复现的部分（如实记录）**：CI 上那 61.7s 的精确时序。原因：`<repo>/.opencode/node_modules` 在 CI 是干净 checkout 必然缺失，冷 npm 缓存下 reify 要 79.6s（issue 作者实测；我这边 `<repo>/.opencode/node_modules` 存在时 `Npm.install` 走 "已安装" 分支不出网）；而我把本机变冷后，fork 出去的安装 fiber 在进程退出前还没跑到网络请求。机制与 #117 相同（reify 的 CPU/IO 落在测试进程主线程），只是安装目标换成了 `<repo>/.opencode`。

## 第二部分：根因

- **根因**：单元测试通过**裸模块级访问器**（`TuiConfig.get/pluginOrigins/waitForDependencies`）使用 `TuiConfig`，而裸访问器的实现是 `makeRuntime` 的惰性 `ManagedRuntime`——首次调用即用**当时的 `process.cwd()`** 构建真实 `TuiConfig.node` layer。该 layer 的 `loadState` 从 cwd 向上找 `.opencode`，`npm.install(dir, { add: "@opencode-ai/plugin" })` 对每个命中目录 forkScoped 一次（`packages/opencode/src/config/tui.ts:229-249`）。在仓库里跑测试，cwd 向上必命中 `<repo>/.opencode`（tracked `tui.json` 声明了 `./plugins/tui-smoke.tsx`）。
- 两条暴露路径：
  1. **真实 cwd 的裸调用**：`test/cli/run/runtime.test.ts` 没隔离 `TuiConfig.get` → 构建 layer → fork 安装到 `<repo>/.opencode`，并把 runtime 记忆化。
  2. **漏传 `plugin_origins` 的 `init()`**：`runtime.ts:1088` 的 `config.plugin_origins ?? (await TuiConfig.pluginOrigins())` 走 `??` 分支。这类调用点实测是 **4 处**（`plugin-add` ×2、`plugin-install` ×1、`plugin-toggle` ×1），**不是 issue 表格里的 10 处**——`plugin-lifecycle` 的 4 处都经 `mockTuiRuntime()`（fixture 构造 `plugin_origins`），`plugin-loader` 的 2 处经 `mkConfig()`（显式带 `plugin_origins`）。这 4 处的 cwd 都已被 spy 到 tmpdir，单独跑不会打到仓库；它们的问题是**消费**路径 1 记忆化的 runtime（拿到仓库的 origins 与安装 fiber）。
- **为什么现在才出现**：路径 1 的安装目标是否出网取决于 `<repo>/.opencode/node_modules` 是否存在；CI 干净 checkout 必然不存在。`runtime.test.ts` 与 `plugin-add.test.ts` 是否同 shard 取决于 bun 的文件哈希分片，PR #82 分支的文件集合把它们分到了同一个 2/3。
- **症状 vs 根因**：issue 的 A/B（"冷 runner 超时"）与链路第 4 步（"从 `packages/opencode` 向上走"）方向正确，但把"裸调"归到了 `plugin-add` 自己的 `??` 分支——那里 cwd 已是 tmpdir；真实 cwd 的裸调用来自 `runtime.test.ts`。

## 第三部分：参考实现对照

非算法修正。内部参考：同目录的 `runtime.boot.test.ts`（对 `TuiConfig.get` 做 `spyOn`，从不构建真实 layer）和 `test/fixture/tui-runtime.ts` 的 `mockTuiRuntime()`（显式构造 `plugin_origins`）。core 包的 `test/preload.ts`（#47222）用环境变量而不是 preload 级 spy 隔离 npm 行为。

## 第四部分：修复方案

全部在测试侧，不改产品代码：

1. **`test/cli/run/runtime.test.ts`**：调用 `runInteractiveMode` 前 `spyOn(TuiConfig, "get").mockResolvedValue(createTuiResolvedConfig())`（与 `runtime.boot.test.ts` 同款，返回一份真实形状的默认配置，不改变被测行为）。
2. **4 处漏传的 `init()`**：`createTuiResolvedConfig({ plugin: [], plugin_origins: [] })`（`plugin-toggle` 那处为 `createTuiResolvedConfig({ plugin_origins: [] })`）。`??` 分支不再触发。逐个确认过：`plugin-add` 第二个用例故意让 `waitForDependencies` 写文件来测重试，只加 `plugin_origins: []` 不改变 fixture 形状与断言（`wait` 仍被调用 1 次）。
3. **防回退守卫（源码契约测试）**：新增 `test/cli/tui/tui-config-isolation.test.ts`，扫描 `test/cli/tui/*.test.ts(x)` 与 `test/cli/run/runtime*.test.ts(x)`：
   - 每个 `TuiPluginRuntime.init(` 所在的 `test(...)`/`it.*(` 用例体内必须出现 `plugin_origins`、`mockTuiRuntime(` 或 `createTuiResolvedConfig({ plugin_origins` 之一；
   - `runtime*.test.ts(x)` 里出现 `runInteractiveMode(`/`runInteractiveLocalMode(` 的用例体内必须出现 `spyOn(TuiConfig, "get"`。
   - 违反即 fail，并打印文件/行号与修法。
4. **不采用 issue 建议的 preload 级 `spyOn(TuiConfig, "pluginOrigins")`**：实测任何测试调用 `mock.restore()`（`runtime.test.ts`、`runtime.boot.test.ts` 的 `afterEach` 都会）会把 preload 装的 spy 一起还原，之后的裸调用重新打到 `<repo>/.opencode`（探针：`mock.restore()` 前 `[]`，之后 `[<repo>/.opencode/tui.json]`）。它给不了进程级保证，还会让人误以为有。
5. **不在本 PR 做**：preload 设 `OPENCODE_DISABLE_PROJECT_CONFIG`（改变所有读项目配置的测试的行为，需单独评估）；产品侧让 `OPENCODE_PURE` 跳过 layer 内安装（行为变更，另开 fix 流程）。

## 第五部分：正确性论证

- **根因消除**：方案 1 消除唯一一处真实 cwd 的裸 layer 构建（shard 全量探针验证：修后三个 shard 的裸调用数 4 → 0）；方案 2 让 `??` 分支在全部 `init()` 调用点不可达，即使将来 runtime 被别处记忆化，TUI 插件测试也不会消费仓库的 origins。
- **不变量保持**：被测代码路径不变——`resolveRunTuiConfig` 仍走 `loadConfig()`，只是拿到 spy 的配置；`TuiPluginRuntime.init` 仍执行完整注册流程，`plugin_origins: []` 与 `[]`（无外部插件）语义一致。fixture 其他字段不动。
- **无回归**：原型（方案 1+2）本机三个 shard 全量跑：1847+1241+1227 用例，除实验环境造成的 4 个（假 registry 指向导致 `installation > latest` ×3、子进程死 registry 导致 `attach mode` 150s）外全绿；这 4 个在正常环境单独复跑全绿。
- **守卫可证伪**：契约测试必须对"把任一调用点的 `plugin_origins` 去掉"或"删掉 `runtime.test.ts` 的 spy"呈 RED（实施时做 falsify 验证）。

## 第六部分：测试用例清单

| 类型 | 用例 | 状态 |
|------|------|------|
| 回归 | `test/cli/tui/tui-config-isolation.test.ts`（源码契约，按行定界用例体）：`test/cli/tui/*.test.ts(x)` 里每个 `TuiPluginRuntime.init(` 所在用例体含 `plugin_origins` 或 `mockTuiRuntime(`；`test/cli/run/runtime*.test.ts(x)` 里每个 `runInteractive(Local)Mode(` 所在用例体含 `spyOn(TuiConfig, "get"`；另有一条"确实扫到了文件"的非空断言 | 已加（本 PR） |
| 新增（falsify） | 去掉 `plugin-add` 一处 `plugin_origins` → `plugin-add.test.ts:42` RED；去掉 `runtime.test.ts` 的 spy → `runtime.test.ts:187` RED；`plugin-toggle` 改回裸 `createTuiResolvedConfig()` → `plugin-toggle.test.ts:232` RED；还原 → 16 pass。**在 dev 的调用点上该测试本身 RED**（4 个文件各报一处） | 已验证 |
| 新增（行为） | 三个 shard 全量 + 临时探针：裸访问器调用 **4 → 0**；`install dir=` 只剩 `test/config/tui.test.ts` 自己构造的 tmp `.opencode`（该测试显式提供 cwd，是被测的产品行为），不再出现 `<repo>/.opencode`；shard 1/2/3：1196 + 1266 + 1869 pass / 0 fail（229 / 113 / 176s） | 已验证 |

## 第七部分：代码更新清单

| 文件 | 函数 / 行号 | 改动概述 | 状态 |
|------|------------|---------|------|
| `packages/opencode/test/cli/run/runtime.test.ts` | `runInteractiveMode` 调用前（L184-186） | spy `TuiConfig.get` → `createTuiResolvedConfig()` | 已改（本 PR） |
| `packages/opencode/test/cli/tui/plugin-add.test.ts` | L37、L80 | `createTuiResolvedConfig` 加 `plugin_origins: []` | 已改（本 PR） |
| `packages/opencode/test/cli/tui/plugin-install.test.ts` | L57 | 同上 | 已改（本 PR） |
| `packages/opencode/test/cli/tui/plugin-toggle.test.ts` | L227 | `createTuiResolvedConfig({ plugin_origins: [] })` | 已改（本 PR） |
| `packages/opencode/test/cli/tui/tui-config-isolation.test.ts` | 新文件 | 源码契约测试 | 已加（本 PR） |

## 第八部分：文档更新清单

| 文档路径 | 要改什么 | 状态 |
|---------|---------|------|
| 本文件 | 复现/根因/方案/验证结果 | 本 PR |
| issue #119 | 回复：裸调用归因修正（4 处而非 10 处；真实 cwd 来自 `runtime.test.ts`）+ preload spy 守卫被 `mock.restore()` 还原的证据 + 修复 | 已发（[评论](https://github.com/lihaokun/opencode/issues/119#issuecomment-7475070819)） |
| `docs/devlog/2026-12-07-pr118-review-and-119.md`（在 PR #118 上） | 归因过程与度量；本 PR 自带 `docs/devlog/2026-12-07-tui-test-real-config-layer.md` | 已写（本 PR 补度量） |
| `AGENTS.md` 无需改；本地 `CLAUDE.md`「已知限制」 | 回写教训（见 devlog） | 本地 |

**后续候选（另开 issue）**：(Q1) 产品侧 `Flag.OPENCODE_PURE` 时 `TuiConfig` layer 跳过 `npm.install`；(Q2) 服务端 `Config` layer 的同构暴露面（issue 已注明另议）；(Q3) harness 层给单测进程一个"仓库外"的默认 cwd，让"向上找到 `<repo>/.opencode`"在测试里结构上不可能。

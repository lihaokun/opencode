# 开发日志 — 单测不再构建真实 TuiConfig layer（#119）

日期：2026-12-07（首轮）/ 2026-12-26（评审轮）
分支：`test/tui-no-real-tui-config-layer` → `dev`
关联：issue [#119](https://github.com/lihaokun/opencode/issues/119)；修正方案 `docs/fixes/tui-test-fix-real-tui-config-layer.md`；归因过程记在 `docs/devlog/2026-12-07-pr118-review-and-119.md`（PR #118）；reviewer 首轮意见 [pullrequestreview-6369297425](https://github.com/lihaokun/opencode/pull/120#pullrequestreview-6369297425)

## 做了什么

**首轮（12-07）**

- `test/cli/run/runtime.test.ts`：`runInteractiveMode` 前 `spyOn(TuiConfig, "get")`——它是 shard 里唯一用**真实 cwd** 触发裸 `TuiConfig.get()` 的测试（栈探针定位），构建的真实 layer 会向 `<repo>/.opencode` 安装 SDK 并把 runtime 记忆化给整个 bun 进程。
- `plugin-add` ×2、`plugin-install` ×1、`plugin-toggle` ×1：`createTuiResolvedConfig({ plugin_origins: [] })`，`runtime.ts:1088` 的 `??` 分支不再触发。
- 新增源码契约测试 `test/cli/tui/tui-config-isolation.test.ts`（按行定界版，93 行）。
- 不采用 issue 建议的 preload 级 `spyOn`：`mock.restore()` 会把它一起还原（实测），给不了进程级保证。

**评审轮（12-26，按 dev `7be2281680` rebase 后）**

- reviewer 两条阻断项（守卫的漏报/误报/作用域缺陷；漏 `resolveRunTuiConfig`/`resolveDiffStyle`/`addPlugin`/裸访问器 + 非递归扫描）逐条在隔离 worktree 实测成立 → 守卫整体重写为 **TypeScript AST**（`typescript` 已是 catalog 依赖）：四条规则 INIT / WAIT / BOOT / BARE，作用域按真实词法嵌套解析（test 回调 → describe 链 + hook；helper 自成作用域），`config` 绑定解析到同作用域最近的声明，递归扫描全 test 树，白名单 `test/config/tui.test.ts`，发现性断言改为按调用点计数。
- 建议项 1：fixture `createTuiResolvedConfig` 默认 `plugin_origins: input.plugin_origins ?? []`（32 处调用点 0 处依赖 `undefined`）。
- 建议项 2：`plugin-loader.test.ts` `initializes external tui plugins in config order` 补 `spyOn(TuiConfig, "waitForDependencies")`——全仓 32 处 `init()` 里唯一缺的；此前不暴露是因为 `wait` 只在文件插件预导入失败可重试时才被调用。
- 建议项 3：删未使用字段；风格对齐 `AGENTS.md`（`const`、函数式数组方法、`Bun.file()`、无不必要解构、`toSorted`）；fix 文档全量重写为 dev 现状（`pluginFileUnder` 门控、只有 `waitForDependencies()` join fiber、首轮守卫 2 条规则非 3 条、行号、访问器与 fiber 关系），不再引用仓库外的本地文件。

## 验证

- **首轮**：契约测试三种突变各自 RED 并报出 file:line；还原 16 pass；在 dev 的调用点上自身 RED（4 个文件）。三个 shard 全量 + 临时探针：裸访问器调用 4 → 0；`<repo>/.opencode` 不再是安装目标；1196 + 1266 + 1869 pass / 0 fail。
- **评审轮 falsify（9 组突变，`cp → 改 → 跑 → cp 回`，不用 `git checkout --`）**：M1 spy 注释掉 → RED；M2 单引号 → PASS（正例）；M3 `plugin_origins: undefined` 交 fixture → PASS（fixture 强转 `[]`，正例）；M4 init 的 config 改裸对象 → RED（仅 INIT）；M5 删 `plugin-loader:785` wait spy → RED（仅 WAIT）；M6 删 `runtime.boot` 第一个用例的 `get` spy → RED（兄弟用例的 spy 不借）；M7 加裸 `TuiConfig.get()` → RED（BARE + 发现性）；M8 wait spy 挪到 `init` 后 → RED；M9 `get` spy 挪到 `runInteractiveMode()` 后 → RED。还原后 12 pass。
- **评审轮合成对照（4 个临时文件）**：S1 `beforeEach` 里的 spy → PASS；S2 spy 只在兄弟用例 → RED；S3 顶层 helper 自带 stub 经 `beforeAll` 调用 → PASS；S4 helper 无 stub、调用者有 → RED。
- **评审轮全量**：`packages/opencode` 单进程全量 4470 pass / 0 fail / 28 skip（4499 用例、296 文件、8m15s）；`tsgo --noEmit` rc=0；oxlint 0 / prettier 0。

## 度量

| 指标           | 数值                                                                                                                                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 新增代码行数   | 首轮 103（runtime.test.ts 5 + 三处 `plugin_origins` 4 + 契约测试 94）；评审轮 +257（契约测试 93 → 346，+2 wait spy，+3 fixture 注释/默认值，-1）                                                                                                  |
| 修改代码行数   | 1（plugin-toggle 那行）+ 1（fixture `plugin_origins` 行）                                                                                                                                                                                         |
| 删除代码行数   | 0（首轮）+ 59（契约测试按行版被替换的实现）                                                                                                                                                                                                       |
| 涉及文件数     | 6（测试/fixture）+ 2（文档）                                                                                                                                                                                                                      |
| 新增测试用例数 | 首轮 16 → 评审轮 12（AST 版按覆盖文件生成 9 + fixture 断言 + 发现性 + 覆盖清单；守卫用例数减少是因为不再按目录全部文件各生成一条）                                                                                                                |
| 测试通过率     | 本机单进程全量 4470 pass / 0 fail / 28 skip                                                                                                                                                                                                       |
| 发现 bug 数    | 1（真实 cwd 的裸 layer 构建）+ 2 个 issue 归因修正 + 1 个休眠缺口（`plugin-loader:785` 缺 wait spy）+ 守卫自身 6 类漏报/误报                                                                                                                      |
| 修复 bug 数    | 1 + 1（休眠缺口）+ 守卫重写                                                                                                                                                                                                                       |
| 迭代轮次       | 首轮：归因 ~15 轮探针、实现 2 轮。评审轮：reviewer 意见核验 ~10 轮探针；AST 守卫 ~8 轮（shorthand `config`、对象解构绑定、`mock.config`、`mkConfig()` helper、兄弟用例借 stub、顺序敏感、发现性与作用域分离）；falsify 2 轮（M4/M6 两版突变写法） |

## 经验教训

- **找"谁毒化了记忆化 runtime"要抓首个用真实 cwd 触发的人**，不是栈顶那个调用者；bun 一个 shard 一个进程，模块级记忆化的作用域是整个 shard。
- **源码契约测试用语法树，不用正则 + 行定界**（评审轮推翻首轮"按行够用"的结论）：正则子串分不清注释与可执行代码、分不清 `undefined` 与有效值；行缩进定界在顶层 helper / 嵌套 describe / hook 面前必然出错。`typescript` 是现成依赖，AST 的代价是守卫文件变长（93 → 346 行），换来的是作用域由真实词法嵌套决定。
- **守卫要对"借用"闭合**：兄弟用例的 stub、调用者手里的 stub、写在调用点之后的 stub，三种借用形态都要 RED；hook 与 describe 体里的 stub 要 PASS。
- **把发现性断言和作用域检查分开**：发现性要枚举全部调用点（包括嵌套 test 里的），作用域检查要跳过兄弟 test——同一个遍历函数同时做两件事会在"只数 1 个调用点"和"兄弟借 stub"之间二选一。
- **fixture 默认值是比守卫更前的防线**：`plugin_origins ?? []` 让「漏传」在源头不可达，守卫只需拦「显式绕开 fixture」。
- **preload 级 `spyOn` 不是守卫**：任何 `mock.restore()` 都会还原它。
- 评审轮发现的一个事实：`TuiConfig.pluginOrigins()`/`get()` 不会 join 安装 fiber，只有 `waitForDependencies()` 会——首轮文档写错了，已修。
- 经验教训已同步回写项目的本地注意事项文件（该文件不进仓库，评审者看不到，所以正文以本 devlog 与 fix 文档为准）。

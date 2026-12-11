# 细化设计 — fcode 改名 / fcode-1-visible-rename

> feature：`fcode-rename`；子计划：`fcode-1-visible-rename`（issue #66 步骤 1）。上游：`docs/research/fcode-rename-research.md`、`docs/design/fcode-rename/architecture.md`（2026-10-26 全部决策闭合后重写）。2026-11-11 二次更名 fmcode → fcode（调研 §1.3a），文中 `fmcode` 字样按 `fcode` 口径理解。本细化不改架构确定的模块划分与接口。

## 1. 范围

覆盖函数/模块：

- `packages/core/src/global.ts` — app 常量改名（trivial）
- `packages/opencode/src/env-alias.ts`（新）— 入口别名
- 凭据：零改动（架构 §4 裁决完全隔离，现状路径已是 fmcode 侧直拼）
- `packages/opencode/src/installation/index.ts` — Method 收缩 + 分发收敛（调研 §4.2）
- `packages/opencode/src/cli/cmd/uninstall.ts`、`packages/opencode/src/cli/cmd/upgrade.ts` — 随 Method 收缩
- `packages/opencode/src/server/mdns.ts` — 服务名
- `packages/opencode/script/build.ts`、`packages/opencode/package.json`、`.github/workflows/fork-release.yml`、`FORK_INSTALL.md` — 产物命名与发布
- `packages/opencode/src/index.ts` — env-alias 接线（首行）

不涉及：项目级 `.fmcode/`（步骤 2）、TUI 标志/README 主体/上游服务（步骤 3）、凭据模块（架构 §4 裁决完全隔离，`auth/index.ts`/`mcp/auth.ts` 零改动）。

## 2. 与已有代码的复用点

- `xdg-basedir` 四变量（原样）
- `Global.Path` 常量对象形态（原样，仅 app 值变）
- `Flag.truthy`、`Flag` 模块（零改动——别名在 Flag 求值前完成）
- fork-release 的 notes 模板与 `__DOCS_BRANCH__` 机制（改内容不改机制）
- `Npm.Service`（不涉——分发收敛删除的是 Installation 内的 npm 调用，与配置目录 SDK 安装无关）

## 3. 错误处理策略

- env-alias 无错误路径
- Installation 收缩后错误面减小（删掉的源各有无关的错误分支）
- mkdir 失败沿 `global.ts` 顶层 await 抛（现状语义，不改）

## 4. 数据结构定义

见架构 §3（`GlobalPaths`、`EnvAlias`）。均为模块私有，无新增跨模块共享类型。

## 5. 模块细化

### 5.1 `core/global.ts` — app 改名

#### 5.1.1 常量替换

- **实现思路**：`const app = "opencode"` → `"fmcode"`；mkdir 全集、Flock 注册、Path 对象形状全部不动（推导连续性：单表达式替换，后续所有派生路径公式不变，自动跟随）。
- **分支覆盖**：无分支。
- **退出覆盖**：mkdir 失败沿顶层抛（现状）。
- **callee 契约**：mkdir recursive（已存在时成功）。
- **正确性论证**：trivial（单常量替换；无逻辑分支）。副作用论证：mkdir 集合同名切换，与官方目录零交集（I_1 成立的机械结果）。

### 5.2 `packages/opencode/src/env-alias.ts`（新）

#### 5.2.1 模块 import 时即执行的别名拷贝（原稿写 `apply()`）

- **功能描述**：把已设且目标未设的 `FMCODE_X` 拷贝为 `OPENCODE_X`。
- **调用关系**：callers: `index.ts`（我们自己的 import 之前声明 import，并在 import 块后、首个 env 敏感模块求值前调用）；callees: `process.env`。注意 ESM 中 import 语句先于模块体求值——`apply()` 不能只在 import 块后调用一次就覆盖"import 求值期间"的读点，因此约束收紧为：**env-alias 的 import 本身不带副作用、apply() 在 index.ts 顶部 import 块之后第一句执行，且任何模块级读 env 的 src 模块（现状：`cli/heap.ts` → core/flag）的 import 必须排在 apply() 的静态 import 之后是无效的**——ESM import 全部先求值，heap.ts 的模块级 Flag 直读发生在 index.ts 任何语句之前。**修正后的方案：env-alias 模块自带副作用（import 即 apply），index.ts 仅需把该 import 放在我们自己 import 的首位。**
- **实现思路**：
  1. 模块常量 `ALIASES: [string, string][]`（显式清单，按架构 §5.2 收入口径）
  2. 单遍循环：`for (const [fmKey, ocKey] of ALIASES)` → `if (env[fmKey] !== undefined && env[ocKey] === undefined) env[ocKey] = env[fmKey]`
  3. **无导出**：`index.ts` 把 `import "./env-alias"` 放在自己的 import 块首位，拷贝在模块求值时执行（2026-12-04 修订：原稿写「导出 `apply()` 供 index.ts 调用」，与 ESM 求值顺序的约束矛盾——import 先于模块体，调用点再早也晚于 import 求值期间的读点；实现与 §5.7 一致，无 `apply`）；模块本体不 import 任何 src 文件
- **分支覆盖**：源未设（跳）/ 源设目标未设（拷）/ 源设目标设（跳）/ 名单外键（无映射，天然跳）。
- **退出覆盖**：无返回值、无错误路径。
- **循环刻画**：`ALIASES.length` 有限，单遍赋值，终止显然。
- **callee 契约**：`process.env` 读写（string | undefined，赋值生效）。
- **显式假设链**：执行早于一切 `OPENCODE_*` 读点——由 index.ts 首行 import + 本模块零 src import 保证；Flag 模块（core/flag）在 index.ts 的 import 图中位于 env-alias 之后求值（评审项：核对 index.ts import 顺序，env-alias 必须第一）。
- **正确性论证**：
  - 前置: 同上假设链
  - 论证: 拷贝后下游读 `OPENCODE_X` 即得 `FMCODE_X` 值 ⇒ 语义等同用户直设；目标已设不拷 ⇒ I_3；清单完整性由 `test/cli/env-alias.test.ts` 的对齐测试机械保证（flag.ts 与 `effect/runtime-flags.ts` 两个来源的用户面键 ⊆ 别名表，排除项显式列举；2026-11-12 评审补齐——原稿承诺的 CI 脚本当时并不存在）
  - 后置: 架构 §5.2 后置条件成立
  - 副作用论证: 仅 process.env 拷贝项写入

### 5.3 凭据（零改动确认）

架构 §4 裁决完全隔离后，`auth/index.ts:10` 与 `mcp/auth.ts:37` 的 `path.join(Global.Path.data, ...)` 在 app 改名后自动指向 `~/.local/share/fmcode/`——**无需任何代码改动**。评审项：grep 两文件确认无 opencode 侧路径构造（I_4）。

### 5.4 `installation/index.ts` — 分发收敛 + 识别改名

- **Method 类型**：`export type Method = "curl" | "unknown"`。
- **method()**：删 checks 数组与排序；保留两个分支：`process.execPath` 含 `path.join(".fmcode", "bin")` → `"curl"`；含 `path.join(".local", "bin")` → `"curl"`；否则 `"unknown"`。
- **latest()**：签名简化为 `() => Effect<string>`（无 method 参数分支——或保留参数以最小化调用面改动，细化定夺：**保留参数**，server handler 仍传，内部忽略；避免动 httpapi 协议）。唯一实现：GitHub API（#65 前先指向 `lihaokun/opencode/releases/latest`——**本步骤即改 URL**，与 #65 的完整双渠道实现解耦：先修"升级换回官方版"的危害，渠道语义 #65 落地）。
- **upgrade()**：只留 curl case；npm/pnpm/bun/brew/choco/scoop case 删除；`upgradeCurl`/`upgradeScriptShell` 删除（#65 重写进程内替换——本步骤 curl case 临时保留还是先删？**决策：本步骤把 upgrade() 收缩为 curl-only 但保留现有 upgradeCurl 实现**（URL 换成不可达？否——upgradeCurl 指向 opencode.ai/install 会装官方版，危害不除）。**最终决策：latest() 改 fork URL；upgrade() 的 curl case 改为返回明确错误 "use the installer script from the release page"**——自动更新入口（cli/upgrade.ts）在 `method === "curl"` 时不再自动执行，等 #65 提供进程内替换。危害即刻消除（不会换回官方版），#65 只需替换这个 stub。
- **schema/helper 删除**：`NpmPackage`、`BrewFormula`、`BrewInfoV2`、`ChocoPackage`、`ScoopManifest`、`getBrewFormula`、`upgradeScriptShell`、`NpmConfig` import、`httpOk` 若无消费者随之删。
- **`cli/upgrade.ts`**：`method === "unknown"` → 现状 return（不升级）；`method === "curl"` → 因 upgrade 为 stub，行为改为发 `UpdateAvailable` 事件（notify 语义）后 return——**自动更新在 #65 落地前整体降级为纯提示**，与 release note 现行"autoupdate: false"要求一致但不再危险。
- **`cli/cmd/upgrade.ts`**：`--method` 选项与 choices 删除（`detectedMethod` 直用）；`method === "unknown"` 的"仍要安装？"交互随 stub 语义调整——unknown 时直接提示手动安装方式并退出（不再提供绕过）；有 target 或无 target 均走 stub 提示（"从 release 页下载安装"），不执行替换。
- **uninstall.ts**：映射表删除；`method` 参数保留（curl → 清 binary/shell PATH；unknown → 只清目录）。shell 配置清理**只认安装器写入的形态**：`# fcode` 标记紧跟一条指向 `~/.fcode/bin` 的 `export PATH=`/`fish_add_path`，或一条独立的指向 `~/.fcode/bin` 的 PATH 行；裸 `# fcode` 注释不认领（注释下用户自己的 PATH 行不删）；`--install-dir` 自定义目录的块不自动删（卸载时无法得知当时的目录，文档说明）；所有含块的候选 profile 都清理，不只第一个。官方 opencode 的 PATH 行属于另一份安装，目录隔离后不在 fcode 卸载范围内（2026-12-01 评审修订 P2-4 → 2026-12-04 独立审查 R-5/决策 D-C 修订：第二轮的「标记下一行任意目录都删」会吃掉用户自己的 PATH 行）。
- **正确性论证**（升级链路收敛）：
  - 前置: 决策"release-only 分发"
  - 论证: latest() 指向 fork ⇒ 提示的版本号正确；upgrade stub ⇒ 不存在"换回官方版"的执行路径（危害根除）；手动命令给出明确指引 ⇒ 用户可完成升级（下载新 release 手动装，#65 后自动化）
  - 不变量保持: 事件类型（UpdateAvailable/Updated）不变；`getReleaseType` 语义不变（签名已改为收已解析版本）；`userAgent()` 已随无消费者接口一并删除（2026-12-04，D-10/✚c）
  - 无回归: 现有 installation 测试按新形态修订（npm/brew 等 latest 用例删除，curl/unknown 用例保留）

### 5.5 `server/mdns.ts`

`host = domain ?? "opencode.local"` → `"fcode.local"`（常量 `MDNS.DEFAULT_DOMAIN` 导出，`web` 命令打印地址时复用）；`name = opencode-${port}` → `fcode-${port}`。**2026-12-04 评审修订（P1-4）**：只改 `mdns.ts` 的 fallback 不够——`cli/network.ts` 的 `--mdns-domain` yargs `default: "opencode.local"` 会在无 flag/无配置时把字符串硬传进来，使 fallback 永不触发；已去掉 yargs default，`resolveNetworkOptionsNoConfig` 在未设时传 `undefined`，fallback 才生效。`core/v1/config/server.ts` 的 describe 同步。

### 5.5b `src/index.ts` / `src/temporary.ts` — `scriptName` 与补全（2026-12-04 评审补充，P1-5 / D-2）

- **现象**：yargs 补全模板用 `$0` 填 `{{app_path}}`/`{{app_name}}`，`scriptName("opencode")` 让 `fcode completion` 生成 `complete … opencode` 并回调 `opencode --get-yargs-completions`；nix 的 `installShellCompletion --cmd fcode` 装到 `fcode` 名下却绑别的命令。调研清单遗漏了 `scriptName`/completion（与 mDNS default 同类：改了字符串常量，没改字符串的来源）。
- **改动**：`PROGRAM = "fcode"` 常量；`index.ts` 的 `show()` usage 判断与 `.scriptName` 同源；`temporary.ts` 同改；用户可见 help 文案（`describe`）与错误提示里的 `opencode <cmd>` 一并改（`tui/serve/web/run/attach/pr/mcp/providers` 的 describe、`cli/error.ts`、`provider/error.ts`、`provider/provider.ts`、`mcp/index.ts`、`acp/service.ts`、httpapi `public.ts` 的描述）。help 快照整体重生成（34 个 key + 30 行 usage）。
- **测试**：`test/cli/completion.test.ts` 子进程断言 bash/zsh 两版脚本含 `fcode --get-yargs-completions` 且不含 `opencode`（对 `scriptName("opencode")` falsify 红）。

### 5.6 构建与发布

- `script/build.ts`：`outfile: dist/<name>/bin/opencode` → `bin/fmcode`；smoke test `binaryPath` 同步；`--user-agent=opencode/${Script.version}` 不改。
- `package.json` bin 字段**删除**（2026-12-01 评审修订，D3）：原指向 npm 发布用的 node shim `bin/opencode`（从 npm 拉 `opencode-<platform>` 包再启动），fork 的 package 为 `private: true` 且不发 npm，shim 对 fork 永远跑不通；连同 shim 文件一起删除，`packages/core/package.json` 同一性质的死 bin 字段一并删除。`bun.lock` 只删对应 workspace bin 块（手工编辑，`--frozen-lockfile` 验证通过；整体重锁会引入与本改动无关的 hoisting 漂移）。
- `nix/opencode.nix` 与 `packages/opencode/Dockerfile`（2026-12-01 评审补充，D5）：产物路径 `dist/<name>/bin/fcode`、`$out/bin/fcode`、`share/fcode/schema.json`、completion `--cmd fcode`、Docker `ENTRYPOINT ["fcode"]`。注意 `nix-eval` 只求值 drvPath 不执行 installPhase，此路径改动未被 CI 验证；nix 包的 attr 名（`packages.<system>.opencode`）与 `opencode-desktop` 不改（内部包名，见调研 §1.3）。
- `fork-release.yml`：资产名生成处 `opencode-` → `fmcode-`；`OPENCODE_CHANNEL: dev` → `latest`（§1.4 选项 b）；内嵌 INSTALL heredoc 的 `~/.opencode/bin` → `~/.fmcode/bin`；`__DOCS_BRANCH__` 链接不变。
- `FORK_INSTALL.md`：二进制名、安装路径、迁移步骤（架构 §6；**2026-12-04 修订**：release channel 由 `dev` 改 `latest`，库文件须**重命名** `opencode-dev.db → opencode.db`，不是「一条 mv 无重命名」）、先卸官方包说明、`fcode --version` 校验命令。

### 5.7 `index.ts` 接线

- 我们自己的 import 首位：`import "./env-alias"`——模块 import 时即执行别名拷贝（自带副作用的 import，无导出被依赖）。ESM import 求值先于 index.ts 模块体，因此"import 块内位置"决定相对顺序：env-alias 排在我们 import 的第一位即早于 heap→flag 等全部 env 读点。外部包（yargs 等）import 无 OPENCODE 读点，排前排后无涉。评审项：env-alias 模块零 src import（防传递引入提前读 env 的模块）。

## 6. 测试计划

- 单元：env-alias 三态 + 清单外键（子进程形态：`bun -e` 设 FMCODE_* 后 import env-alias，断言 OPENCODE_* 出现/不覆盖）；method() 的 `.fmcode/bin`、`.local/bin`、其他三分支。
- 回归：installation 测试修订（删包管理器源用例）；全量 config/tui/plugin 套件（Global.Path 消费面零逻辑改动证明）；凭据读写回归（login→读回落 fmcode 侧；opencode 侧 auth.json 存在时 fmcode 读不到它——隔离性负例）。
- E2E（真实进程，隔离 XDG）：首启建 fmcode 七目录；`~/.local/share/opencode/auth.json` 存在时 fmcode 侧未登录（隔离负例，`debug config` 或 providers 命令验证）；凭据写入路径用 `auth` 模块的 set API 在单测覆盖（CLI 登录是交互式 OAuth，不做真实进程自动化）；`fmcode --version`/`--help` 文案；dev 构建 `OPENCODE_CHANNEL=dev` → `opencode-dev.db`，模拟 release `latest` → `opencode.db`。
- 边际：`OPENCODE_DB` 显式路径（零改动验证）、`FMCODE_CONFIG` 设置后等效 `OPENCODE_CONFIG`、Windows（CI 无 runner 则记录未测面）。

## 7. 完整性自检 checklist

- [x] 所有函数实现思路推导连续（5.2.1 三步、5.4 逐文件）
- [x] 所有分支已覆盖（alias 三态、method 三分支）
- [x] 所有退出点已刻画（alias 无错误路径；mkdir 失败沿现状抛）
- [x] 所有 callee 调用显式引用其 pre/post（existsSync / process.env / Global.Path / mkdir）
- [x] 所有循环有终止性论证（alias 单遍有限清单）
- [x] 所有上游事实显式列出（H1-H4 + ESM import 求值顺序与副作用 import 机制 + fork-release 渠道变量流向）

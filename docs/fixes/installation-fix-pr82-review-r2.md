# 修正方案 — PR #82 第二轮评审发现（升级链路 / plugin 门禁 / CLI 入口）

- 日期：2026-12-03；2026-12-04 修订：D-7/D-8/D-10 由「不采纳」改为采纳（D-10 改为删除），D-1～D-10 全部拍板（见文末表）
- 对应 PR：[#82](https://github.com/lihaokun/opencode/pull/82)，评审 head `6cf6b8e440`
- 评审：lihaokun 2026-12-03 `CHANGES_REQUESTED`（P1 ×12、P2 ×4 组）；第一轮（2026-11-28）的修复记录见 `docs/devlog/2026-12-01-pr82-review-round.md`
- 基线：`6cf6b8e440`（本地分支 `fixes/issues-65-68-analysis`）
- 分类（§7 步骤 2）：**混合**。
  - 逻辑错误（文档确认后直接修）：P1-3、P1-4、P1-5、P1-7、P1-8b、P1-10、P1-11、P1-12 ×4、P2-2b、P2-3、P2-4
  - 契约/架构层（需同步修订设计文档 §4.3 细化后再实施）：P1-1/2（#67 门禁定义）、P1-6（新增不变量「同一 binDir 同时只有一个升级」）、P1-8a（修订决策「不为替换窗口做回滚」）、P1-9（删 seam = 改测试策略）
- 流程说明：第一轮评审修复只写了 devlog，未产出本文档，属流程偏差（§7 步骤 2 要求非显而易见的错误先出修正方案）。本轮起按 §7.1 执行；第一轮的决策（D1–D6）不再重开。

## 0. 问题清单与处置

| 编号 | 问题 | 核实 | 采纳 | 类别 |
|---|---|---|---|---|
| P1-1 | 全局配置声明的路径插件恒跳过 SDK 安装 | ✅ `merge(Global.Path.config, …)` 传目录，`dirname(dir)` ≠ `dir` | ✅ | 架构 |
| P1-2 | 门禁谓词按配置文件位置而非插件文件位置；`CONFIG_CONTENT` 在安装循环后 merge | ✅ 四种来源全部漏装 | ✅ | 架构 |
| P1-3 | `Effect.promise(...).pipe(Effect.catch(...))` 不恢复拒绝 | ✅ 实测：`catch` 只处理 `Fail`，`promise` 拒绝是 `Die` | ✅ | 逻辑 |
| P1-4 | mDNS 默认域名 `opencode.local` 仍由 yargs 默认值硬传 | ✅ `network.ts:25` | ✅ | 逻辑 |
| P1-5 | `scriptName("opencode")` 使补全脚本回调 `opencode` | ✅ 实测 `completion` 输出 `complete … opencode` | ✅ | 逻辑 |
| P1-6 | 固定 `.staging-<ver>` 并发共用；无进程间互斥 | ✅ 仓内已有 `Flock`（`core/src/util/flock.ts`） | ✅ | 架构 |
| P1-7 | `downloadToFile`：`writer()` 同步抛、`void writer.write` 丢拒绝、`end()` 先于流失败检查 | ✅ 实测 `/dev/full`：`drained` 成功、`end()` 返回 0、4 次 unhandledRejection | ✅ | 逻辑 |
| P1-8a | Windows park 后新文件 rename 失败无回滚 → 安装删空 | ✅ 且重跑时 `rm(.old)` 会删掉唯一的旧二进制 | ✅ | 架构（修订决策） |
| P1-8b | `archive.ts` PowerShell 单引号/`[]` 未处理 | ✅ `ripgrep/binary.ts:64` 已有正确模式 | ✅ | 逻辑 |
| P1-9 | `FCODE_GITHUB_API/DOWNLOAD` 在发布二进制中无条件生效 | ✅ 无门控；且**无任何测试消费**（PR 描述的 E2E 说法不实） | ✅ | 架构（测试策略） |
| P1-10 | 基线前导零放行 → `semver.major` 抛 `TypeError`；三处文法不齐 | ✅ 实测抛错 | ✅ | 逻辑 |
| P1-11 | uninstall 清理与 `--install-dir` 不一致；`includes(".fcode")` 过宽；`includes("# fcode")` 误匹配 | ✅ 逐条跟踪 | ✅ | 逻辑 |
| P1-12i | 随机测试退化（LCG 最低位交替 → 100 样本 0 beta；`prefix===0` 永不成立） | ✅ 复现：seed `0x666d` 下 beta=0 | ✅ | 逻辑（测试） |
| P1-12ii | `fakeReleaseHandler` 漏 darwin；两个用例写真实 `dirname(execPath)` | ✅ | ✅ | 逻辑（测试） |
| P1-12iii | uninstall 测试未隔离 `os.homedir()` | ✅ 真实 `~/.bashrc` 排在候选首位 | ✅ | 逻辑（测试） |
| P1-12iv | macOS 数据目录写成 `~/Library/Application Support`，实为 `~/.local/share` | ✅ `xdg-basedir@5.1.0` 无平台分叉 | ✅ | 文档 |
| P2-1 | 文档同步：devlog「已回写 CLAUDE.md」；设计文档 7 处过期；Closes/Refs 过期 | ✅ | ✅ | 文档 |
| P2-2a | 同一循环两次 `ConfigPlugin.load(dir)` | ✅ | ✅（并入 P1-1/2） | 逻辑 |
| P2-2b | TUI 门禁扫 `plugin(s)` 目录会误触发 | ✅（有缓解：无 `tui.json` 声明插件时循环不跑） | ✅ | 逻辑 |
| P2-3 | 升级链路细节 7 项 | ✅ 逐项核实（见 §4.3） | 部分（见 §2.4） | 逻辑 |
| P2-4 | 测试/风格 4 项 | ✅ | ✅ | 逻辑 |

**评审没提、核对时发现的相关事实**（一并处理，标 ✚）：
- ✚a `POST /global/upgrade` 的 `GlobalUpgradeInput` 用 `semver.valid` 校验——fork tag `1.18.31-fmv2.1` 恰好是合法 semver（prerelease 段），**但 `v1.18.31-fmv2.1` 带 `v` 会被 400**；handler 不 strip `v`。与 P2-3 的 200 用例一起补断言。
- ✚b `Installation.method()` 把任何 `.local/bin` 路径识别为 `curl`（上游既有），而 fork 安装器默认装 `~/.fcode/bin`；`--install-dir ~/.local/bin` 是合法用法，这放大了 P1-11 和 P2-3「`package.json` 污染共享目录」。
- ✚c `installation/index.ts` 的 `isLocal()/isPreview()/userAgent()` 无消费者（与 P2-3 的 `ChildProcess/AppProcess` 同类）。

---

## 第一部分：现象与复现

> 每条给出：现象 / 出错路径 / 预期 vs 实际 / 最小复现。标注「已实测」的复现在写本文档时已在 `6cf6b8e440` 上运行过（命令见各条），其余在第六部分固化为回归用例时验证 RED。

### P1-1 全局配置的路径插件恒跳过 SDK 安装

**现象**：`~/.config/fcode/opencode.json` 写 `"plugin": ["./my-plugin.ts"]`（文件在 `~/.config/fcode/my-plugin.ts`）时，`@opencode-ai/plugin` 不会装进 `~/.config/fcode/node_modules`，插件 `import "@opencode-ai/plugin"` 失败。PR 之前（上游无条件装）可工作——**回归**。

**出错路径**：`config.ts:432` `merge(Global.Path.config, global, "global")` → `mergePluginOrigins(source = 目录, …)` → `origin.source = "/home/u/.config/fcode"`。门禁 `config.ts:342-344`：`path.dirname(origin.source) === dir` → `"/home/u/.config" === "/home/u/.config/fcode"` → false。`Global.Path.config` 在 `directories` 里（`paths.ts:26`），所以门禁对它求值过，只是声明分支永不匹配；仅当 `~/.config/fcode/{plugin,plugins}/` 恰有文件时扫描分支救回。

**最小复现**（已实测，纯函数）：
```
path.dirname("/home/u/.config/fcode") === "/home/u/.config/fcode"   // false
```

### P1-2 门禁谓词语义与 `OPENCODE_CONFIG_CONTENT` 时序

**现象**：四种来源声明的路径插件都不触发安装：① 全局配置（P1-1）；② 项目根 `opencode.json` 声明 `"./.opencode/x.ts"`（source = `<root>/opencode.json`，dirname = root，root 不在 `directories`）；③ `OPENCODE_CONFIG`/`OPENCODE_TUI_CONFIG` 单文件；④ `OPENCODE_CONFIG_CONTENT`（`config.ts:506` 在 `for (const dir of directories)` **之后** merge，source 是字面量；且 `loadConfig` 对非文件源跳过 `resolveLoadedPlugins`，相对 spec 未规范化）。

**根因层面的现象**：判据「配置文件在 dir 里」≠「SDK 能被解析到」。ESM/Bun 从**插件文件所在目录**向上找 `node_modules`（`plugin/loader.ts:139` `import(row.entry)`，`entry` 是插件文件的 `file://` URL）；`npm.install(dir)` 装到 `<dir>/node_modules`。二者只在「插件文件落在 dir 子树内」时等价。文件型配置的 spec 在加载时已规范化为绝对 `file://` URL（`config/plugin.ts:42-60` `resolvePluginSpec`，按**声明它的配置文件目录**解析；tui.json 同样，`tui.ts:95`）——所以 origin 上已经有真实位置，门禁只是没用它。

**尾部斜杠**：`OPENCODE_CONFIG_DIR` 原样进入 `directories`（`paths.ts:39`），`"/tmp/cfg/"` 与 `path.dirname("/tmp/cfg/opencode.json")` = `"/tmp/cfg"` 不等。

**最小复现**：第六部分 T-1b（全局配置）、T-1c（项目根声明 `.opencode/x.ts`）、T-1d（`OPENCODE_CONFIG_CONTENT`）——三条在 `6cf6b8e440` 上 RED。

### P1-3 `Effect.promise(...).pipe(Effect.catch(...))` 是死代码

**现象**：`config.ts:338-340`、`tui.ts:241-243` 意图「`ConfigPlugin.load` 失败当空」，实际拒绝以 Die 逃出，杀死 `loadInstanceState` / `TuiConfig` layer 构建。实际触发概率低（Glob 对不存在/不可读目录返回 `[]`），但处理分支不可达。

**最小复现**（已实测，effect `4.0.0-beta.83`）：
```
promise    + catch       -> NOT recovered (cause=Error: boom)
promise    + catchCause  -> RECOVERED ("caught")
tryPromise + catch       -> RECOVERED ("caught")
```
依据：`Effect.d.ts` `catch` 注释「only handles recoverable errors. It will not recover from unrecoverable defects」；`internal/effect.js:690` `promise` 对拒绝 `resume(die(e))`。仓内 `tui.ts:121-129` 已用 `catchCause` 并写了同样注释。

### P1-4 mDNS 默认域名未改名

**现象**：`fcode serve --mdns` 广播 `fcode-<port>` @ **`opencode.local`**。`mdns.ts:11` `domain ?? "fcode.local"` 永不触发：`network.ts:22-26` `--mdns-domain` 的 yargs `default: "opencode.local"`，`resolveNetworkOptionsNoConfig`（`:66-68`）无配置时传 `args["mdns-domain"]`（字符串）。help 快照 3 处仍显示 `[default: "opencode.local"]`（`help-snapshots.test.ts.snap:18-19, 221-222` +1）。设计文档 `fcode-rename/detailed-design.md §5.5` 把它列为 trivial 改名，但只改了 `mdns.ts`。

### P1-5 `fcode completion` 误绑 `opencode`

**现象**（已实测，`bun src/index.ts completion`）：
```
#compdef opencode
' reply=($(COMP_CWORD=… opencode --get-yargs-completions "${words[@]}"))
  compdef _opencode_yargs_completions opencode
```
yargs `18.0.0` `completion.js:217-226` 用 `$0` 生成脚本，`scriptName("opencode")` 硬设 `$0`（`yargs-factory.js:856-859`）。bash 脚本末行 `complete … opencode` 把函数绑到 `opencode`，`fcode <Tab>` 走默认文件名补全；若 PATH 上有官方 `opencode`，补全回调的是它。`nix/opencode.nix:84` `installShellCompletion --cmd fcode` 安装到 `fcode` 名下——所以文件被 source，内容却绑别的命令。`index.ts:38` `text.startsWith("opencode ")` 是给 `--help` 输出判断"是否是 usage 行」的，同名耦合。

### P1-6 并发升级共用 staging 目录

**现象**：两个进程（多窗口启动的自动更新、自动 + 手动 `fcode upgrade`、自动 + `POST /global/upgrade`）目标同一版本时共用 `<binDir>/.staging-<ver>`：B 的 `mkdir` 无害，但 B 的 `cleanup`（`Effect.ensuring`）在 B 结束时 `rm -rf` 整个目录——若 A 仍在解压/校验，A 读到半写入文件；极端情况 A 把 B 写了一半的 `fcode` rename 到现役路径（校验和是对 A 自己下载的字节算的，但 A 校验后 B 可能覆盖了 staging 里的文件，A rename 的是 B 的半成品）。异常强杀残留的脏目录也会被静默复用。

**现状**：无任何进程间互斥；`FORK_INSTALL.md:113` 对 Python 安装器写了「不要并行运行」，进程内更新器没有对应保护。仓内 `core/src/util/flock.ts` 是 mkdir 型跨进程锁（心跳 + 过期检测，`Flock.effect(key, opts)` 是 `acquireRelease` 封装），`models-dev.ts:223` 已用同样理由（并发 CLI 竞争缓存文件）。

### P1-7 `downloadToFile` 三处写盘错误丢失

**现象**（已实测，`/dev/full`，Bun 1.4.4）：
```
drained ok: true  written counter: 262144      ← 4×64KB 全部"成功"
writer.end() resolved: 0                        ← 0 字节落盘，无人检查
unhandledRejection: Error: ENOSPC … ×4          ← void writer.write 丢掉的拒绝
```
1. `index.ts:122` `Bun.file(dest).writer()` 在 Effect 外同步调用——实测不存在目录 → `ENOENT` 同步抛，只读目录 → `EACCES` 同步抛 → 以 Defect 逃出（与模块头注释「每个 fs 步骤走两扇门之一」矛盾；实际可达性低：`mkdir(stagingDir)` 刚成功过，但 `/dev/full` 类设备和权限变化仍在窗口内）。
2. `:126` `void writer.write(chunk)`：`FileSink.write` 返回 `number | Promise<number>`（`bun-types/s3.d.ts:7-16`），pending 时返回 Promise；丢弃 = 无背压 + 拒绝变 unhandledRejection + `written` 计的是输入字节而非落盘字节（`:141` 的 `written === 0` 守卫因此失效）。
3. `:133-135` `writer.end()` 在 `:136` `Exit.isFailure(drained)` **之前**：断流时仍先 end；若 end 报错，返回 `cannot close` 掩盖真实网络错误并跳过 `fs.rm(dest)`。

**修后对照**（已实测）：`Stream.mapEffect((chunk) => Effect.tryPromise({ try: async () => await writer.write(chunk), catch: … }))` → `drained: FAILED: disk write failed: Error: ENOSPC`，`written: 0`。

### P1-8a Windows park 后无回滚

**现象**：win32 上 `rename(live → .old)` 成功后，`rename(staged/fcode.exe → binDir/fcode.exe)` 失败（杀软扫描占用、权限）→ 报 `replacement failed …; rerun the upgrade`，此时 `binDir` 只有 `fcode.exe.old`。**重跑**：`:315` `attempt(rm(parked))` 删掉唯一的旧二进制（持有者已退出），`:317` rename ENOENT → 误导性 `cannot park the running executable (is another fcode running?)`；staging 被清理，用户手里没有可执行文件，只能用安装器恢复。

**设计现状**：`detailed-design.md:102/114` 明确「不为 rg/package.json 失败窗口做回滚（回滚同样可失败，复杂度不成比例）」——该论证针对 POSIX 上「主二进制已是新文件、捆绑件未更新」的**自愈窗口**，没有覆盖 Windows 上「主二进制本身消失」这个**不可自愈**状态。决策需要修订，不是绕过。

### P1-8b `archive.ts` PowerShell 引号

**现象**：`Expand-Archive -Path '<zip>' -DestinationPath '<dest>'`——用户目录含 `'`（`O'Brien`）命令被截断；含 `[`/`]` 被 `-Path` 当通配符。`zipPath` = `<binDir>/.staging-<ver>/<asset>`，后两段受文法约束，唯一不受控的是 `binDir = dirname(execPath)`。参考 `core/src/ripgrep/binary.ts:64`：`-LiteralPath '…'.replaceAll("'", "''")`，且捕获 stderr（`archive.ts` 现在非零退出只给 `extraction failed`，丢 PowerShell 错误文本）。

### P1-9 `FCODE_GITHUB_API/DOWNLOAD` 无门控

**现象**：`index.ts:29-30` 模块加载期读 env，发布二进制无条件生效；资产和 `sha256sums.txt` **同源**来自 `GITHUB_DOWNLOAD`，所以校验和对重定向的 host 不提供任何保护——能影响子进程环境的途径（恶意项目 `.env`、shell hook）可让自动更新静默替换二进制。上游对应的 `OPENCODE_MODELS_URL` 同样无门控（有先例），但上游没有「同源校验和」这个放大器。

**核对出的事实**：全仓**没有任何测试**消费这两个变量（`git grep FCODE_GITHUB -- packages/opencode/test` 为空；单测用 `HttpClient` layer 注入，`upgrade-probe.ts` 用 `mock.module`）。PR 描述「E2E with real binaries against a local fake GitHub (seams)」不实——该说法来自 PR 早期版本，对应测试在后续提交中删除/改为 layer 注入，seam 留了下来。删除不影响任何现有测试。

### P1-10 基线前导零

**现象**（已实测）：`semver.major("01.18.31-fmv2")` → `TypeError: Invalid Version`。`version-compare.ts:12` `BASELINE = [0-9]+\.[0-9]+\.[0-9]+` 放行前导零，`cli/upgrade.ts:26` `getReleaseType(InstallationVersion, latest)` 对原始字符串调 `semver.major` → 抛出；TUI 启动路径 `upgrade().catch(() => {})` 吞掉 → 该构建自动更新静默死亡。`fork-release.yml:82` 同样放行基线与 `fmv` 段前导零，`fm-install.py:30-31` `NUMBER` 全部禁止——三处不齐。头注释「mirrors that grammar exactly」对 `fmv<N>` 段不成立（workflow 允许 `fmv02`，parser 拒绝，installer 拒绝）。

### P1-11 uninstall 清理三处不一致

逐条跟踪 `cleanShellConfig`（`uninstall.ts:234-262`）对 `fm-install.py --install-dir ~/.local/bin` 写入的块（`# fcode\nexport PATH=/home/u/.local/bin:"$PATH"`）：
1. `:244` 删 `# fcode`，`:251` 下一行只跳过含 `.fcode/bin` 或 `fish_add_path` 的 → `export PATH=/home/u/.local/bin` **保留**，标记已删 → 孤儿 PATH 项，下次 `getShellConfigFile` 找不到（`:226`）。fish 路径不受影响。
2. `:256` `trimmed.includes(".fcode")` 无 `/bin` → `.fcode-tools/bin` 等无关行被删。
3. `:226` `content.includes("# fcode")` 匹配 `# fcode-custom` → 误认配置文件并提前返回。

### P1-12 四项测试/文档事实错误

- **(i)** `version-compare.test.ts:98-101` LCG `state*1103515245+12345`：乘数与增量均为奇数 → `state` 最低位每次翻转，`next(2)` 返回的就是最低位；stable 样本耗 6 次调用（偶数，奇偶保持），beta 耗 7 次。序列只能是「全 stable」或「1 个 beta + 99 stable」（已实测：seed `0x666d` → **beta=0**；seed 1/2 → 1；seed 3/12345 → 0）。`:136` `{ ...a, channel: "beta", betaNumber: 0 }` 对比 `b`（`betaNumber = 1+next(3)` ∈ {1,2,3}）→ `prefix === 0` 数学上永不成立，「正式版高于同名 beta」断言执行 **0 次**（该性质只被 `:43`/`:73` 的定向用例覆盖）。
- **(ii)** `installation.test.ts:66` `win32 ? "windows" : "linux"` 漏 darwin → macOS 上 5 个升级用例 404（CI 矩阵只有 ubuntu/windows，潜伏）；`:232`/`:244` 两个用例不用 `withBinDir()`，在真实 `dirname(process.execPath)`（如 `~/.bun/bin`）下建删 `.staging-*`——只读 bun 目录时会以 `cannot create staging directory` 失败而非断言的消息。
- **(iii)** `uninstall.test.ts` `withProfile` 只设 `SHELL`/`XDG_CONFIG_HOME`，但 `getShellConfigFile`（`uninstall.ts:192` `os.homedir()`）候选顺序 `~/.bashrc, ~/.bash_profile, ~/.profile, $XDG_CONFIG_HOME/bash/.bashrc…`——真实 home 的三个文件先被探测；开发机 `~/.bashrc` 含 `# fcode` 时 `:61`/`:67` 两个用例必失败。`Global.Path.home` 尊重 `OPENCODE_TEST_HOME`（`core/global.ts:19`，test preload 已设），但 uninstall 没走它。
- **(iv)** `xdg-basedir@5.1.0` `xdgData = XDG_DATA_HOME || ~/.local/share`，无平台分叉 → macOS 数据目录是 `~/.local/share/fcode`。`FORK_INSTALL.md:193` 与 `fcode-rename/architecture.md:158` 写 `~/Library/Application Support`（同一文档 `:181` 的 H1 写对了，自相矛盾）。macOS 用户照做会得到空历史。

---

## 第二部分：根因分析

### 2.1 P1-1/2（门禁）：用「配置文件的位置」代替了「插件文件的位置」作为解析根

症状是四种来源漏装；根因是门禁谓词建模了错误的量。`npm.install(dir)` 的效果是「dir 子树内的文件能解析到 SDK」，正确谓词是「存在一个将被加载的插件，其文件路径在 dir 子树内」。`dirname(source) === dir` 只是这个谓词在「spec 恰好指向声明配置所在目录」时的特例。PR 原版在 `config.test.ts` 里用 `OPENCODE_CONFIG_DIR + <dir>/opencode.json + "../plugins/x.ts"` 测过「文件在 dir 外」的负面情形，却把「配置在 dir 内」当成主判据——测试 fixture 的形状（配置与插件同在 `OPENCODE_CONFIG_DIR`）掩盖了它。

`OPENCODE_CONFIG_CONTENT` 的时序是同一根因的另一面：门禁在循环内按「到目前为止的 origins」判断，而 CONFIG_CONTENT 在循环后才进入 origins。

### 2.2 P1-3：与第一轮 `installation/index.ts` 同族

`Effect.promise` 把拒绝变成 Die；`Effect.catch`/`mapError` 只看 Fail。第一轮在 installation 里修了 `mapError`/`ignore` 两处，没把同一模式在 config/tui 的门禁里搜一遍（举一反三缺失，§7 步骤 3）。

### 2.3 P1-4/P1-5：改名只改了「字符串常量」，没改「字符串的来源」

`mdns.ts` 的 fallback 和 nix 的 `--cmd fcode` 都改了，但真正决定运行时值的是 yargs 的 `default` 和 `scriptName`。fcode-rename 调研把 mDNS 列入「trivial 替换」，没列 `scriptName`/completion（调研 §1.3 清单遗漏），实现照着清单做，遗漏就传到了实现。

### 2.4 P1-6/P1-7/P1-8：升级链路的「单进程、单文件、乐观 IO」三个隐含假设

- 单进程：staging 目录用确定性名字，隐含「同时只有一个升级者」（P1-6）。
- 单文件原子性：设计只论证了主二进制的 rename 原子性，把多文件序列的部分失败当作可自愈窗口；Windows 上「主二进制消失」打破了这个论证（P1-8a）。
- 乐观 IO：`writer()` 不抛、`write()` 不拒绝、`end()` 总成功——三个假设各对应一处丢失的错误（P1-7）。

### 2.5 P1-9：seam 的生命周期超出了它的消费者

两个 env 变量为已删除的 E2E 测试而加，测试改用 layer 注入后 seam 没有一起删。无消费者的 seam 按「奥卡姆剃刀」原则应整体砍掉（CLAUDE.md「无现消费者的 seam 一律砍掉」）。

### 2.6 P1-10：三处文法各自演化

parser 头注释声称镜像 workflow，实际 `fmv<N>` 段不一致；而 `getReleaseType` 绕过 parser 直接调 semver，把「parser 放行但 semver 拒绝」的交集暴露成异常。

### 2.7 P2-3 的处置（部分采纳）

| 子项 | 核实 | 处置 |
|---|---|---|
| 未用的 `ChildProcess/AppProcess/appProcess` | ✅ 无使用 | 删（连带 ✚c 三个死导出） |
| `cmd/upgrade.ts` `latest()`/`method()` 缺 catch；本地高于 latest 时文案错误 | ✅ `FormatError` 无 `UpgradeFailedError` 分支 → `Unexpected error` + 堆栈 | 修：catch → `prompts.log.error` + outro；`compare < 0` 时改文案「运行版本比 latest 新」不装 |
| sha256sums 锚定 64 hex + 大小写 | ✅ 后缀匹配、大小写敏感 | 修（低成本，防格式漂移） |
| 流式 sha256 省内存 | ✅ 现为整包 `arrayBuffer()`；**实测资产 76 MB（linux-x64）/ 62 MB（darwin-arm64）**，评审写的 40MB 偏小 | **采纳**（2026-12-04 修订，原判不采纳）：P1-7 重写 `downloadToFile` 后在 `mapEffect` 里加一行 `hasher.update(chunk)`，校验直接用下载时算出的摘要，删掉二次整包读取——少一次 76 MB 堆分配 + 一次 76 MB 磁盘读；测试面不增（mismatch 用例 oracle 不变） |
| `topDir` 按已知包名定位 | ✅ 取 readdir 第一个目录 | 修：要求**恰好一个**顶层目录，否则报错列出内容（不猜） |
| `package.json` 污染 `~/.local/bin` | ✅ `moves` 含 `rootPkg`；安装器不放它；**运行时无任何读点**（`installation/`、`cli/cmd/` 无 `package.json` 读取）；内容是 `build.ts:224-237` 的 npm 平台约束（`os/cpu/libc/preferUnplugged`），面向已删除的 npm 分发渠道 | **采纳，且比评审建议更彻底**（2026-12-04 修订，原判不采纳）：升级**不搬** `package.json`（`moves` 删 `rootPkg` 条）。决策 5「整体替换、无白名单」的目的是新捆绑的**可执行**件自动跟上，对无消费者的文件不成立。`build.ts` 继续产出（资产结构、nix/Dockerfile 不受影响；是否从资产里移除是另一决策，不在本轮）。设计文档决策 5 措辞收窄为「`bin/` 下全部文件」 |
| `latestBeta` 翻页 / 过滤 draft / 超时 | ✅ 翻页无、draft 无、超时无 | 翻页：**不采纳**——仓库当前 9 个 release（4 beta），`per_page=100` 单页覆盖；beta 的 `-beta.<k>` 单调递增，最新 beta 永远在首页；stable 走 `/releases/latest` 不受影响。**引入条件**：release 总数 ≥ 80 时加翻页（`page=` 循环到空页），写入代码注释与设计文档。draft 过滤：修（schema 加 `draft`，filter 加 `!draft`——误建 draft 不该被当成最新 beta，正确性修复）。超时：修（`httpOk` 外包 `Effect.timeout("30s")`，三条调用点共享） |
| `info()` 硬编码 stable + orDie | ✅ 且**核出新事实**：`Installation.info()` 与 `Info` 类型在整个仓库**无任何消费者**（`src`/`test`/`packages/client` 均无 `.info()` 调用），上游 `origin/dev` 同样没有——上游遗留的接口成员 | **采纳，改为删除**（2026-12-04 修订，原判「保持接口」）：删 `info()` + `Info`，与 ✚c（`isLocal/isPreview/userAgent`）、P2-3 的 `AppProcess` 同性质——无消费者的接口成员整体砍掉，不给死代码做设计。恢复条件：「需要 `/global/info` 类端点时从上游形状恢复并补错误通道」 |
| `Bun.file(rootPkg).exists()` 走 tryPromise | ✅ | 随「不搬 package.json」一并消失（`rootPkg` 逻辑整体删除） |

---

## 第三部分：参考实现对照

### 3.1 门禁（P1-1/2）对照上游

上游（`origin/dev` `config.ts:439-460`、`tui.ts:234-250`）**无门禁**：每个 `dir` 无条件 `npm.install`。所以上游对所有四种来源都「能工作」（代价是每次启动对每个配置目录都跑 npm）。fork 的 #67 收益就是省掉这些 npm 调用；门禁的目标是「只对真正需要的 dir 装」。对照结论：参考实现的「装到每个 dir」之所以正确，正是因为插件文件总在某个 dir 子树内（上游文档约定 `.opencode/plugin(s)` 或 `OPENCODE_CONFIG_DIR`）；fork 的门禁要保住这个正确性，就要用同一个几何判据（文件 ∈ dir 子树），而不是配置文件位置。

### 3.2 PowerShell 调用对照 `core/src/ripgrep/binary.ts:58-69`

```ts
const shell = (yield* Effect.sync(() => which("powershell.exe") ?? which("pwsh.exe"))) ?? "powershell.exe"
… `Expand-Archive -LiteralPath '${archive.replaceAll("'", "''")}' -DestinationPath '${dir.replaceAll("'", "''")}' -Force`
if (result.code !== 0) throw new Error(result.stderr.trim() || … || `ripgrep extraction failed with code ${result.code}`)
```
三点优于 `archive.ts`：`-LiteralPath`、`'`→`''`、优先 `pwsh.exe`、stderr 透出。`archive.ts` 改为同形。

### 3.3 并发锁对照 `core/src/models-dev.ts:223-226`

```ts
// Flock is cross-process: concurrent opencode CLIs can race on this cache file.
yield* Effect.scoped(Effect.gen(function* () { yield* Flock.effect(lockKey); … }))
```
同样的「并发进程写同一文件」问题，仓内既定解法是 `Flock.effect(key)` 包住整个临界区。升级的临界区 = mkdir staging → 替换完成；锁 key 用 `binDir` 的绝对路径。

### 3.4 文件写盘对照

仓内无流式写盘先例（`ripgrep/binary.ts:110-117` 整包 `arrayBuffer` + `fs.writeWithDirs`）。effect 提供 `Stream.mapEffect` + `Sink.forEach`；Bun `FileSink.write` 文档明确「若写 pending 返回 Promise」。正确形态：每个 chunk `await write`（背压 + 拒绝可见），`end()` 放在流结果判定**之后**且其失败不覆盖流错误。

---

## 第四部分：修复方案

> 决策项用 **[D-n]** 标出；**2026-12-04 用户已逐条拍板**（结论与被否决备选见文末「决策项」表）。各节的「推荐 / 备选」保留为论证记录。

### 4.1 门禁（P1-1/2/3、P2-2a/b）

**[D-1] 谓词改为「插件文件落在 dir 子树内」**（推荐，理由见 §2.1）：

```ts
// 解析后的 spec：file:// URL（文件型配置已规范化）或仍是相对路径（CONFIG_CONTENT / 远程配置）
// 返回插件文件绝对路径；npm spec 返回 undefined
// （2026-12-04 独立审查 R-8/D-K 修订：原稿按 isFilePath(source) 分流；实现中相对 spec 只有两个
//  产出源——CONFIG_CONTENT/远程（loader 按 cwd 兜底）——其余一律 fail-closed，不猜 source 是文件还是目录）
function pluginFilePath(spec: string, source: string): string | undefined
  if (!isPathPluginSpec(spec)) return undefined
  if (spec.startsWith("file://")) return fileURLToPath(spec)        // 解析失败 → undefined
  if (path.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)) return path.resolve(spec)
  if (source === "OPENCODE_CONFIG_CONTENT" || /^https?:\/\//.test(source)) return path.resolve(process.cwd(), spec)
  return undefined

function pluginUnder(dir: string, origins: Origin[]): boolean
  const root = path.resolve(dir) + path.sep
  return origins.some((o) => { const f = pluginFilePath(o.spec, o.source); return f !== undefined && (path.resolve(f) + path.sep).startsWith(root) })
```
- `needsPluginSdk(dir, origins)` = `pluginUnder(dir, origins)`；**删除 `ConfigPlugin.load(dir)` 的门禁调用**（自动发现的 `.opencode/plugin(s)/*` 文件本来就在 dir 子树内，由循环末尾 `mergePluginOrigins(dir, list)`（`config.ts:502-503`）纳入 origins——只要把这一步挪到门禁**之前**，一次扫描就够，顺带修 P2-2a）。
- `OPENCODE_CONFIG_CONTENT` 的 origins 在循环前预读，但**只交给门禁**（局部 `contentOrigins`），不提前 `mergePluginOrigins`：提前 merge 会让 content 声明的同身份插件在 first-wins 去重里压过文件声明的、翻转其记录 scope（`plugin/tui/runtime.ts:259` 用 scope 选写入目录）。循环后原位置的 `merge(source, next, "local")` 不变。
- 尾部斜杠：`pluginUnder` 用 `path.resolve` 两侧规范化，`directories` 不动。
- TUI 侧（`tui.ts:239-248`）：`installDirs = data.dirs.filter((dir) => pluginUnder(dir, data.pluginOrigins))`，**删除 `ConfigPlugin.load(dir)` 扫描**（TUI 从不自动发现 `plugin(s)` 目录，P2-2b）。
- P1-3：随删除消失；`config.ts:502` 循环末尾的 `load(dir)` 改 `Effect.tryPromise(...).pipe(Effect.catch(() => Effect.succeed([])))`（它现在在门禁之前，拒绝不该炸整个 state load）。
- 注释更正：删除/改写 `config.ts:471-473`「SDK import resolves from the declaring config file's directory」。

**[D-1 备选 b]** 最小修补（保留 `dirname(source)===dir` + 三条特判）——不推荐，见前文分析。**[D-1 备选 c]** 删门禁恢复无条件装——放弃 #67 已验收的收益，不推荐。

不变量 I-gate：`对每个 dir：装 ⇔ 存在将被加载的插件文件 ∈ dir 子树`。`⇐` 由谓词定义保证；`⇒` 的「将被加载」= `cfg.plugin_origins` 的全部条目（server）或 `tui.json` 声明的 origins（TUI）——与 loader 的输入一致。

### 4.2 mDNS（P1-4）

`network.ts:25` yargs 去掉 `default`（改为 `default: undefined`，describe 改为「default: fcode.local」），`resolveNetworkOptionsNoConfig` 的 `?? args["mdns-domain"]` 保留（undefined 时 `mdns.ts` 的 `?? "fcode.local"` 生效）；`core/v1/config/server.ts:13` describe 改 `fcode.local`；help 快照按 `bun test --update-snapshots` 刷新（3 处 default 行消失）；`httpapi-mdns.test.ts` 的 mock 加 `host` 记录并断言默认 `fcode.local`、`--mdns-domain x.local` 覆盖。`temporary.ts` 不动（dev 入口）。

### 4.3 completion / scriptName（P1-5）

**[D-2]** `index.ts:48` `.scriptName("fcode")`；`index.ts:38` 的 usage 判断改为检查 `text.startsWith("fcode ")`（与 scriptName 同源——抽常量 `PROGRAM = "fcode"`）；`temporary.ts:7` 同改。影响面：help 快照 34 个 key 名 + 30 行 usage（`toMatchSnapshot` key 由测试写死 `"opencode ${argv}"`——测试侧改为 `PROGRAM` 常量或 `fcode`，快照整体重生成）；`describe` 文案 `tui.ts:74`/`serve.ts:9`/`web.ts:34` 的 "opencode" 一并改（用户可见 help）。新增测试：`bun src/index.ts completion` 输出含 `complete … fcode` 且不含 `--get-yargs-completions` 回调 `opencode`（子进程，放 `test/cli/completion.test.ts`）。
**[D-2 备选]** 保持 `scriptName("opencode")` 让 help 文案不变、只改 nix 不生成补全——放弃补全功能，不推荐。

### 4.4 并发锁 + staging（P1-6）

**[D-3 推荐]** `Flock.effect(\`upgrade:${path.resolve(binDir)}\`, { timeoutMs: 60_000 })` 包住 `mkdir → 替换` 整段（`Effect.scoped`）；staging 改 `fs.mkdtemp(path.join(binDir, ".staging-"))`（残留脏目录不再被复用；每个进程独立目录）。锁等待超时 → `UpgradeFailedError("another upgrade is in progress")`。`Flock` 默认 `staleMs: 60s` 心跳过期检测处理「持锁进程被杀」。
**[D-3 备选]** 只做 `mkdtemp` 不加锁——两进程仍会竞争 rename 到同一目标路径（后者的 cleanup 不会删前者文件了，但两个进程各自 rename 同名文件到 `binDir/fcode`，第二次 rename 覆盖第一次——结果仍是完整文件，因为每个 staging 都是完整的）。**评估**：仅 mkdtemp 已消除「半写入文件被 rename」的唯一路径（staging 隔离）；锁是额外保证「不会两个进程都做替换」。推荐 mkdtemp + 锁，但锁可作为 D-3 的可选项让用户选。
测试：`Flock` 在测试中用真实实现（`Global.Path.state` 已被 preload 隔离到 tmp）；回归用例：两进程并发 `upgrade` 同 target，第二个等锁后成功，`binDir` 终态完整；RED 在 `6cf6b8e440` 上不可确定性复现（竞态），用「第二个进程开始时锁目录已存在」作为可观察锚点。

### 4.5 `downloadToFile`（P1-7）

```ts
const writer = yield* Effect.try(() => Bun.file(dest).writer()).pipe(Effect.mapError(() => fail(`cannot open ${dest} for writing`)))
let written = 0
const pumped = response.stream.pipe(
  Stream.mapEffect((chunk) => Effect.tryPromise({ try: async () => (written += await writer.write(chunk)) , catch: (e) => fail(`cannot write ${dest}: ${String(e)}`) })),
  Stream.runDrain,
)
const drained = yield* Effect.exit(pumped)
if (Exit.isFailure(drained)) {
  yield* attempt(() => fs.rm(dest, { force: true }))
  return yield* fail(`download failed: ${errorMessage(Cause.squash(drained.cause))}`)   // 不再 end()
}
yield* Effect.tryPromise(async () => { await writer.end() }).pipe(Effect.mapError(() => fail(`cannot close ${dest}`)))
if (written === 0) { rm; fail("download was empty") }
```
**流式摘要（D-7，2026-12-04 采纳）**：`mapEffect` 内同时 `hasher.update(chunk)`，`downloadToFile` 返回 `{ bytes: number, sha256: string }`；调用方直接用返回的摘要与 `sha256sums.txt` 比对，删除 `index.ts:246-253` 的整包 `arrayBuffer()` 二次读取（实测资产 76 MB：少一次堆分配 + 一次磁盘读）。摘要是对**实际落盘前的流字节**算的，与对落盘文件算等价的前提是「写盘无静默丢失」——这正是本条三个通道保证的（`write` 被await、`end` 被检查）。
回归：`/dev/full` 不可移植（Windows 无），用「`dest` 指向只读目录下的路径」测 `cannot open`（unix），用 `Stream` 中途抛错测「不调用 end 且 rm」（现有 handler 可注入断流）；摘要正确性沿用现有 checksum-mismatch / happy-path 用例（oracle 不变：mismatch 仍报 `checksum mismatch`，happy path 仍成功）。

### 4.6 Windows park 回滚（P1-8a）

**[D-4 推荐]** park 后主二进制 rename 失败 → `attempt(rename(parked → live))` 回滚，错误文案保留 `replacement failed`；且 **park 之前的 `rm(parked)` 改为「仅当 `binDir/fcode.exe` 存在时才删」**（防止重跑时删掉唯一二进制：若 live 不存在而 `.old` 存在，先把 `.old` 改回 live 再继续——这是 P1-8a 描述的「删空」状态的自愈）。POSIX 侧按设计决策不做回滚（rg/package.json 窗口），文档保持。
**[D-4 备选]** 只加「live 不存在则先恢复 `.old`」的自愈，不做失败后回滚——留下「用户必须重跑一次」的窗口但不再删空。
设计文档修订点：`detailed-design.md` §5.3 步骤 10 + I_2 边界声明增加 Windows 主二进制一回滚；`architecture.md:32` 「任何一步失败 → 保留原二进制」在 Windows 上由回滚保证，POSIX rg/package.json 窗口如实保留。
**未验证面**（延续第一轮）：真实 Windows 运行中 exe 的 rename-back 行为只能在 win32 CI 以 fixture 验证（非运行中进程）。

### 4.7 `archive.ts`（P1-8b）

改用 `-LiteralPath` + `replaceAll("'", "''")` + `pwsh.exe` 优先 + 非零退出透出 stderr（与 ripgrep 同形）；`installation/index.ts:260-270` 的 `extract` 把 `Archive.extractZip` 的错误文本带进 `extraction failed: <stderr>`。回归：unix 上用 fake spawner 断言命令行含 `-LiteralPath` 与 `''` 转义（路径含 `'`）。

### 4.8 删除 `FCODE_GITHUB_*` seam（P1-9）

**[D-5 推荐]** 整体删除（`index.ts:29-30` 改常量）；PR 描述的 E2E 段落改写为「单测通过 HttpClient layer 注入」。理由：零消费者、同源校验和使它成为纯风险面。若将来需要真实二进制 E2E，引入条件记为「构建时 define（`OPENCODE_GITHUB_API` 作为 bun build `define`，仅在测试构建中注入）」而非运行时 env。
**[D-5 备选]** 保留但门控 `InstallationLocal`（本地构建才生效）——发布二进制 `InstallationChannel=latest`，seam 关闭；但 dev 构建（`bun run src/index.ts`）仍可被 env 注入。比删除多一个分支、少一份安全；不推荐。

### 4.9 前导零（P1-10）

`version-compare.ts:12` `BASELINE` 改 `(0|[1-9][0-9])` ×3（与 semver/`fm-install.py` 一致）；`getReleaseType` 改用已解析的 `ForkVersion`（签名 `getReleaseType(current: ForkVersion, latest: ForkVersion)`——调用方 `cli/upgrade.ts` 两处都已解析；`cmd/upgrade.ts` 不调用）。`fork-release.yml:82` 的 `fmv[0-9]+` 同步收紧为 `fmv(0|[1-9][0-9]*)`（已发布的 tag 无前导零，不影响历史）。回归：`parseVersion("01.18.31-fmv2")` → undefined；`getReleaseType` 不再接收字符串。

### 4.10 uninstall（P1-11）

`cleanShellConfig`：`# fcode` 后的**下一行若是 `export PATH=`/`fish_add_path` 则整行删**（标记块语义 = 安装器写入的两行）；独立行匹配改 `.fcode/bin`（与上游 `.opencode/bin` 同形）；`getShellConfigFile` 匹配改行级 `^# fcode$` 或 `.fcode/bin`。`FORK_INSTALL.md` 第 4 步补「若用了 `--install-dir`，卸载后手动删该 PATH 行」。
**[D-6]** `Installation.method()` 的 `.local/bin → curl` 是上游既有（识别手动 install 脚本的用户），fork 安装器默认不用它；**保持不动**（改它会让 `--install-dir ~/.local/bin` 用户的 `fcode upgrade`/`uninstall` 失效），文档说明即可。

### 4.11 四项测试/文档（P1-12）

- (i) 随机 sweep 重写 PRNG：`state = (state * 1103515245 + 12345) & 0x7fffffff` 改为 **mix 过的取值** `const r = (state = … ) ; r = ((r >>> 15) ^ r) * 0x2545f491 …`——或直接换 `state % n` 为 `Math.floor(state / 0x7fffffff * n)` 不行（仍有位偏差）；采用 **xorshift32 + 取高位**：`state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 16) % n`。`betaNumber` 直接采样 `next(3)`（含 0），`:136` 改 `betaNumber: b.betaNumber`；加显式覆盖 `betaNumber: 0` 与两位数的定向用例；加「采样集合至少含 N 个 beta 与 M 个 stable」的 sanity 断言防止再次退化。
- (ii) `fakeReleaseHandler` 用与 `assetName()` 同一映射（`darwin`/`win32→windows`/`linux`，抽成测试 helper）；`:232`/`:244` 两用例加 `withBinDir()`。
- (iii) `getShellConfigFile` 改用 `Global.Path.home`（尊重 `OPENCODE_TEST_HOME`）；测试 `withProfile` 不再依赖 `XDG_CONFIG_HOME` 的候选顺序——直接把 profile 放 `<testHome>/.bashrc`。
- (iv) `FORK_INSTALL.md:193`、`fcode-rename/architecture.md:158` 改为「全平台 `~/.local/share`（xdg-basedir 无平台分叉）」。

### 4.12 P2-1 / P2-3 / P2-4

- P2-1：devlog「已回写 CLAUDE.md」→ 改为「已回写本地规则文件（仓库规则文件为 `AGENTS.md`，不随 PR 提交）」；设计文档 7 处按 §4 修订点同步（见第八部分）；PR 描述的 Closes/Refs 整理：核实后**保持 `Closes #68 #67` + `Refs #66 #65`**——#66 是三步 issue（步骤 1 用户层改名 = 本 PR 的 `fcode-1-visible-rename`；步骤 2 项目级二选一、步骤 3 TUI 标志/上游托管服务是后续子计划，设计文档 §1/§5.6 明确不在本步），写成 `Closes #66` 会在合并时关掉一个未完成的 issue；按 PR 原有口径「issue 关闭是用户决定」补一句说明。
- P2-3 已在 §2.4 表；P2-4：`httpapi-global.test` 恢复 200 用例（同时覆盖 ✚a：带 `v` 的 target 应被 handler strip——handler `global.ts:97` 加 `replace(/^v/, "")`）；`env-alias` 加 `OPENCODE_PURE`（用户可见 `--pure`，设计文档把它归为「进程内标识」是误判）并从 EXCLUDED 移除；`OPENCODE_DIRECT_TRACE`/`REPO_CLONE_GITHUB_BASE_URL`/`SESSION_PATCH_LOCK_MS` 不加（未向用户文档化，属内部）；`env-alias.test` 加 runtime-flags.ts 扫描；`build.ts:184` `as any` 改为 `as BunBuildTarget`-style 正确类型（若类型不可得则 `// oxlint-disable-next-line` + 理由）；测试里的 `else` 改 early-return。
- ✚c + D-10：删 `isLocal/isPreview/userAgent/USER_AGENT` 与 `info()`/`Info`——全部是无消费者的接口成员（上游遗留），不给死代码做设计；恢复条件记入代码注释（`/global/info` 类端点需要时从上游形状恢复并补错误通道）。
- D-8（2026-12-04 采纳）：`upgrade()` 的 `moves` 删除 `rootPkg → binDir/package.json` 一条（`index.ts:305-308` 整段删除，含 `Bun.file(rootPkg).exists()` 的 `Effect.promise`）。资产结构不变（`build.ts` 继续产出 `package.json`，nix/Dockerfile 不受影响）；安装器与升级的终态由此一致（都不放 `package.json`）。

---

## 第五部分：正确性论证

### 5.1 门禁（D-1）

- **根因消除**：谓词从「配置文件 ∈ dir」改为「插件文件 ∈ dir 子树」，与 ESM 解析规则一一对应（loader `import(entry)`，`npm.install(dir)` → `<dir>/node_modules`）。四种漏装来源在几何判据下统一成立：全局配置的 spec 已是 `file://…/.config/fcode/x.ts` → 在 `Global.Path.config` 子树内 ✓；项目根声明 `./.opencode/x.ts` → 规范化为 `<root>/.opencode/x.ts` → 在 `<root>/.opencode` 子树内 ✓；`OPENCODE_CONFIG`/`TUI_CONFIG` 单文件同理；`CONFIG_CONTENT` 的相对 spec 按 cwd 解析（loader 兜底规则一致）→ 落在哪个 dir 子树就装哪 ✓，其 origins 在循环前预读 → 门禁能看到 ✓。
- **不变量 I-gate 保持**：`装 ⇔ ∃ 将被加载的插件文件 ∈ dir 子树`。`⇐` 由谓词；`⇒` 需 origins 集合 = loader 的输入集合：server 侧 `cfg.plugin_origins` 由同一个 `mergePluginOrigins` 累积（循环末尾自动发现 + 各配置源），门禁在**第二遍**对完整的 origins 集合求值（2026-12-04 独立审查 R-4/D-B 修订：第 1 批把门禁留在合并循环内，`directories` 有固定顺序、`OPENCODE_CONFIG_DIR` 永远最后，「后处理的配置声明指向先处理目录」这一方向会漏；现在配置合并与自动发现扫描先全部完成，再逐目录门禁+安装）。跨目录引用两个方向都成立：插件文件落在哪个目录就装进哪个。
- **无回归**：现有 5 个门禁用例（`config.test.ts:1169-1287`、`tui.test.ts:934-940`）全部在新谓词下成立（fixture 的插件文件都在 `OPENCODE_CONFIG_DIR` 子树内或明确在外）；symlink 用例：`pluginUnder` 用 `path.resolve`（不解析 symlink），symlink 文件本身在 dir 内 ✓。

### 5.2 并发（D-3）

- **根因消除**：临界区互斥由 `Flock` 保证（mkdir 原子 + 心跳）；staging 隔离由 `mkdtemp` 保证。两者独立：无锁时两进程各自完整 staging，rename 到同目标后者覆盖前者（终态完整）；无 mkdtemp 时锁已排除并发，但强杀残留仍可能被复用（`mkdir recursive` 不报错）→ 所以两者都要。
- **不变量**：`任一时刻 binDir/fcode 要么旧要么新`（I_2）在并发下成立：锁内才 rename；`.old` 回滚（D-4）补齐 Windows 主二进制。
- **无回归**：`Flock` 依赖 `Global.Path.state`（已由 `global.ts:33` 初始化；测试 preload 隔离）；`installation.test.ts` 的 layer 无需加 `Flock`——`Flock.effect` 是纯函数（用 `setGlobal` 的全局 state），不加 layer 依赖。

### 5.3 `downloadToFile`（4.5）

- **无回归**：happy path 行为不变（`write` 同步返回 number 时 `await` 无开销）；背压恢复（`mapEffect` 串行）。流式摘要（D-7）的正确性依赖同一前提：摘要输入 = 流字节 = 落盘字节，由「写盘三通道」保证（任何丢失都是 typed failure 而非静默）。
### 5.4 park 回滚（D-4）

- **根因消除**：不可自愈状态「`binDir` 无 fcode.exe」由两条消除：失败后 `rename(.old → live)` 恢复；启动时若 live 缺失而 `.old` 存在先恢复再 park。回滚本身可失败（Windows 持锁）——失败则报原错误 + `; the previous executable was kept as fcode.exe.old`，用户仍可用安装器恢复；比「删空」严格更好。
- **不变量**：I_2 在 Windows 上从「park 后到 rename 前无 fcode.exe」的瞬时窗口，收窄为「仅在回滚也失败时」。

### 5.5 其余（逻辑类）

trivial 或单点：P1-3（组合器语义，§1 已实测）、P1-4/P1-5（默认值来源）、P1-8b（引用同仓正确模式）、P1-10（文法收紧 + 去掉 semver 二次解析）、P1-11（匹配规则与写入方对齐）、P1-12（测试 oracle 修正；文档事实修正）。每条第六部分有 RED→GREEN。

---

## 第六部分：测试用例清单

| 类型 | 用例 | 状态 |
|---|---|---|
| 回归 | T-1a `config.test`：全局配置目录（`Global.Path.config` 指向 tmp）声明 `./p.ts` → 装；npm-spec 不装 | 已加: `installs the plugin SDK for a path plugin declared in the GLOBAL config`（RED 已验证；npm 负例沿用原有用例） |
| 回归 | T-1b `config.test`：项目根 `opencode.json` 声明 `./.opencode/p.ts`，cwd 在项目内 → 装到 `.opencode` | 已加: `…declared by the PROJECT ROOT config`（RED 已验证） |
| 回归 | T-1c `config.test`：`OPENCODE_CONFIG_CONTENT` 声明绝对路径插件 → 装 | 已加: `…declared only via OPENCODE_CONFIG_CONTENT`（RED 已验证） |
| 回归 | T-1d `config.test`：`OPENCODE_CONFIG_DIR` 带尾斜杠 + `opencode.json` 声明 `./p.ts` → 装 | 已加: `…carries a trailing slash`（RED 已验证） |
| 回归 | T-1e `config.test`：`ConfigPlugin.load` 拒绝（`spyOn` 抛）→ state 仍加载、不装 | 已加: `survives a failing plugin directory scan`（RED 已验证：原实现以 Die 逃出） |
| 回归 | T-1f `tui.test`：`.opencode/plugin/x.ts` 存在但 `tui.json` 只声明 npm 插件 → 不装（P2-2b） | 已加: `tui: does not install … for an auto-discovered server plugin file`（守卫：tui.ts 的 `load` 扫描已删除，对旧谓词 falsify 仍绿，因为旧 TUI 门禁的扫描分支在 tui.ts 而非谓词里——这是代码删除守卫） |
| 新增 | T-1g `tui.test`：`tui.json` 声明 `../elsewhere/p.ts`（dir 外）→ 不装 | 已加: `tui: does not install … for a declared path plugin outside the config dir`（对旧谓词 falsify 红） |
| 修改 | T-1h `config.test` 原「declared path plugin 装进 configDir」用例：fixture 是 `../plugins/x.ts`（文件在 configDir **外**），编码的是旧谓词 → 改为负例 `does not install into a config dir whose declared path plugin lives outside it`；`tui.test` 原正例 fixture 同形（`../my-plugin.ts`）→ 文件移入 configDir、声明改 `./my-plugin.ts` | 已改（oracle 修订，见下文「oracle 修订说明」） |
| 回归 | T-2 `help-snapshots`：无 `[default: "opencode.local"]`；`httpapi-mdns.test`：host 默认 `fcode.local`、flag 覆盖 | 已加: `httpapi-mdns` 新增 `a configured mdnsDomain is advertised instead of the default` + 原用例补 host 断言（RED 已验证：旧默认为 `opencode.local`）；help 快照重生成后 30 行 usage 为 `fcode`、0 处 `opencode.local`（falsify：恢复 yargs `default` → 快照用例 RED） |
| 回归 | T-3 `completion.test`（子进程）：脚本含 `complete … fcode`、`fcode --get-yargs-completions`，不含 `opencode` | 已加: `test/cli/completion.test.ts`（bash + zsh；RED 已验证：HEAD 输出 `#compdef opencode`） |
| 回归 | T-4 `installation.test`（**`.live`**，真时钟)：预先 `Flock.acquire` 同 key → fork `upgrade` → 300ms 后 binDir 未动、无 staging → release → join 成功、新二进制就位。falsify（stub 掉 `Flock.effect`）→ RED。staging 私有：预放旧命名残留 `.staging-1.18.31-fmv2.1/` → 升级后仍存在且本次 mkdtemp 已清理；falsify（改回固定名）→ RED | 已加 |
| 回归 | T-5a `installation.test`：binDir 只读 → typed `UpgradeFailedError`、无 Die（unix only；mkdtemp 先于 writer 失败，文案为 `cannot create staging directory`） | 已加 |
| 回归 | T-5b `installation.test`：handler 的 ReadableStream 在首块后 `controller.error` → `download failed`、staging 已清（partial 不残留）。`end` 未调用未直接 spy——由实现顺序保证（`end` 在流成功之后） | 已加 |
| 回归 | T-6 `installation.test`：回滚与自愈分支在 win32 守卫内，CI 无法以运行中进程驱动 → **源码契约测试**（断言 `process.platform === "win32"` 守卫、`parkedExists()…rename(parked, live)` 自愈、`restore = …rename(parked, live)`）；另有一个 unix 用例固定「unix 不 park、`.old` 原样保留」的边界。**端到端回滚仍只能在 win32 真机验证**（见未验证面） | 已加（契约级） |
| 回归 | T-7 `test/util/archive.test.ts`：`expandArchiveCommand('/home/o'brien/…')` 含 `-LiteralPath '/home/o''brien/…'`、不含 `-Path '`；`[x]` 原样 | 已加（抽成纯函数，全平台可测） |
| 回归 | T-8 `installation.test`：env 设 `FCODE_GITHUB_DOWNLOAD=http://127.0.0.1:9` → 所有请求 URL 仍以 `https://github.com/`/`https://api.github.com/` 开头 | 已加 |
| 回归 | T-9 `version-compare.test`：六种前导零（基线三段 / fmv / .M / beta.k，各带与不带 v）→ undefined；`0` 本身合法（`fmv0`、`.0`、`beta.0`）。`getReleaseType` 改收 `ForkVersion`（类型层面不再可能传原始串） | 已加 |
| 回归 | T-10 `uninstall.test`：`# fcode` + `export PATH=~/.local/bin` 块整块删；`.fcode-tools/bin` 行保留；`# fcode-custom` 不被认领 | 已加（3 用例；RED 已验证：对 HEAD 版 `uninstall.ts` 跑新用例，`~/.local/bin` 行未被删、`.fcode-tools` 行被删、lookalike 被认领） |
| 修改 | T-11 `version-compare.test` 随机 sweep：新 PRNG + sanity（≥20 beta、≥20 stable、betaNumber 含 0 与两位数） | 已改（随第 2 批，`884b470d45`：xorshift32 取高 16 位；sanity 断言采样含 ≥20 beta、≥20 stable、betaNumber 含 0 与两位数；同前缀 stable/beta 对由采样派生——随机同前缀对约 1/3000 概率，原 `stableOverBeta` 分支从未执行） |
| 修改 | T-12 `installation.test` fixture 平台映射 + `:232`/`:244` 用 `withBinDir()` | **第 2 批只做了前半**（`fakeReleaseHandler` 平台映射，`884b470d45`）；后半（两用例 `withBinDir()`）当时**误记为已改**——独立审查 R-1 发现两用例仍无隔离、在真实 `~/.bun/bin` 下建 staging。第 5 批补上（`withBinDir()` + 源码契约「每个调 `upgrade()` 的用例都隔离 execPath」+ `afterAll` 泄漏检查；falsify：去掉一处隔离 → 契约用例 RED） |
| 修改 | T-13 `uninstall.test`：profile 放 `<Global.Path.home>/.bashrc` | 已改（`withProfile` 写 `<tmp home>/.bashrc` + `OPENCODE_TEST_HOME` + `XDG_CONFIG_HOME=<tmp>/xdg-config`；`getShellConfigFile` 改读 `Global.Path.home`。falsify：换回 `os.homedir()` 的旧实现 → 经 `withProfile`/`getShellConfigFile` 的用例 RED（独立审查更正：是 5 条不是 8 条，另 3 条与 home 无关）——旧实现不看 `OPENCODE_TEST_HOME`，测试会读写**真实** home 的 profile） |
| 新增 | T-14 `httpapi-global.test`：200 成功用例恢复 + 带 `v` target 成功 | 已加（随第 2 批，`884b470d45`：`for (const target of ["9.9.9", "v9.9.9"])` → 200；500 用例的 target 改 `8.8.8`，不再依赖被 strip 掉的 `v`） |
| 新增 | T-15 `env-alias.test`：扫描 `runtime-flags.ts`；`FCODE_PURE` 生效 | 已加（`covers every runtime-flags.ts key …` + `copies FCODE_PURE to OPENCODE_PURE`（子进程，断言 `process.env` 与 `Flag.OPENCODE_PURE` 两读点）；RED 已验证：改 EXCLUDED 前三条用例同时 RED；falsify：删 `FCODE_PURE` 行 → 3 RED，把 `AUTO_SHARE` 目标改名 → runtime-flags 扫描 + 悬空检查 2 RED） |
| 新增 | T-16 `test/cli/upgrade-cmd.test.ts` + `upgrade-cmd-probe.ts`（子进程）：`latest()` 抛 → 输出含错误文案、`uncaught` 为 null、不含 `Unexpected error`；beta 运行版本新于 latest → `newer than the latest release`、不调 `upgrade`；同版本 → `already installed`。falsify（HEAD 版 cmd）→ 2 RED | 已加 |
| 新增 | T-17 `installation.test`：顶层目录数 ≠ 1 → `exactly one directory` 错误列出内容（fixture：tar 内两个顶层目录）；大写 hex sums 被接受 | 已加 |
| 新增 | T-18 `installation.test`：列表含 `draft: true` 的最大 tag → 仍选非 draft 的最大 beta | 已加（并入 beta channel 用例） |
| 新增 | T-19：摘要来自下载流——不再有 `arrayBuffer()` 二次读取；happy-path 与 checksum-mismatch 用例的 oracle 不变即证明流式摘要正确 | **无独立测试**（独立审查更正：原文写「源码契约 grep 为 0」但没有这样的用例）；由既有 happy-path / mismatch 用例覆盖——摘要若算错，这两条必有一条红 |
| 新增 | T-20 `installation.test`：happy path 断言 `package.json` **不存在**（原断言反转，oracle 修订随 D-8） | 已加 |

**oracle 修订说明（T-1h，须 reviewer 知情）**：两个第一轮写的正例 fixture 都把插件文件放在 configDir **外**、靠声明路径引用，然后断言「装进 configDir」——这只在旧谓词（按声明文件位置）下成立，而旧谓词正是本轮要修的根因。按 D-1 的新语义，这两个 fixture 的正确期望是「不装」，所以一个改为负例（config）、一个把文件移入 configDir 保持正例（tui）。这是 oracle 随契约修订，不是为过测试改用例（workflow §5.4 / 「分阶段实施门禁与 fixture 冲突」条）。

## 第七部分：代码更新清单

| 文件 | 函数 / 位置 | 改动 | 状态 |
|---|---|---|---|
| `packages/opencode/src/config/config.ts` | `needsPluginSdk`、`loadInstanceState` 循环 | 谓词改 `ConfigPlugin.pluginFileUnder`；`load(dir)` 挪到门禁前并 `tryPromise`+`catch`；CONFIG_CONTENT 的 origins **只喂给门禁**（局部 `contentOrigins` 列表，不提前 merge 进 `plugin_origins`——提前 merge 会让 content 声明的同身份插件在 first-wins 去重里压过文件声明的、翻转其 scope；最终 merge 位置不变）；注释重写；删 `isPathPluginSpec` 导入 | 已改 |
| `packages/opencode/src/config/tui.ts` | `:239-248` | `installDirs = dirs.filter(pluginFileUnder)`；删除 `load` 扫描与 `isPathPluginSpec` 导入 | 已改 |
| `packages/opencode/src/config/plugin.ts` | `pluginFilePath`、`pluginFileUnder` | 新 helper，放在 `ConfigPlugin` 命名空间内（config/tui 共用；无新 src 值导入，不触环） | 已改 |
| `packages/opencode/src/cli/network.ts`、`packages/core/src/v1/config/server.ts` | `--mdns-domain` | 去 default；describe 改 `(default: fcode.local)` | 已改 |
| `packages/opencode/src/index.ts`、`src/temporary.ts` | `scriptName`/usage 判断 | `PROGRAM = "fcode"` 常量；`show()` 判 `startsWith(PROGRAM + " ")` | 已改 |
| `packages/opencode/src/cli/cmd/{tui,serve,web,attach,pr,run,mcp,providers}.ts`、`cli/error.ts`、`provider/{error,provider}.ts`、`mcp/index.ts`、`acp/service.ts`、`server/routes/instance/httpapi/public.ts` | describe / 提示文案 | 用户可见的 `opencode <cmd>` → `fcode <cmd>`（仅字符串） | 已改 |
| `packages/opencode/src/server/mdns.ts`、`cli/cmd/web.ts` | `DEFAULT_DOMAIN` 导出；web 启动横幅 | `publish` 用 `"fcode.local"`（`mdnsDomain ?? DEFAULT_DOMAIN`）；web 打印实际 host | 已改 |
| `packages/opencode/src/installation/index.ts` | `upgrade`、`downloadToFile`、`getReleaseType`、`latestBeta`、常量、死导出 | Flock（`Effect.exit` 捕获其 Die）+ mkdtemp；写盘三通道 + 流式摘要（返回 `{bytes, sha256}`）；park 回滚/自愈（`restore` 以 `Effect.exit` 报告成败，失败文案附 `.old` 位置）；`getReleaseType(ForkVersion, ForkVersion)`；draft 过滤 + `HttpClient.transform(Effect.timeout 30s)`；删 seam；删 `info()/Info`、`isLocal/isPreview/userAgent/USER_AGENT`、`ChildProcess`/`AppProcess`（layer 依赖只剩 `httpClient`）；删 `rootPkg`；sums 锚定 64-hex + 大小写不敏感 + 容忍 `*`；topDir 唯一 | 已改 |
| `packages/opencode/src/util/archive.ts` | `expandArchiveCommand`（新，导出供测）、`extractZip` | `-LiteralPath` + `'`→`''`；`pwsh.exe` 优先；非零退出透出 stderr | 已改 |
| `packages/opencode/src/cli/upgrade.ts` | `:26` | `getReleaseType(current, parsed)` | 已改 |
| `packages/opencode/src/cli/cmd/upgrade.ts` | `:22`/`:31`/`:46-47` | `method()`/`latest()` 失败 → `prompts.log.error` + outro；`compare<0` → `newer than the latest release` | 已改 |
| `packages/opencode/src/cli/cmd/{github.handler,debug/index,pr,run/splash}.ts`、`test/lib/cli-process.ts`、`test/cli/help/help-snapshots.test.ts`（第 4 批，独立审查补列） | 横幅/提示里残留的 `opencode` 字面量；harness 注释随 serve 横幅 | 已改（`967bf157c1`） |
| `packages/opencode/src/cli/cmd/uninstall.ts` | `ownsProfile`/`getShellConfigFile`/`cleanShellConfig` | `ownsProfile` 行级（`# fcode` 行 / `export PATH=` 含 `/.fcode/bin`）；`Global.Path.home`；标记块语义：`# fcode` 下一行若是 PATH 命令则删（任意目录，安装器写什么删什么）；独立 PATH 行仅当含 `/.fcode/bin` 才删 | 已改 |
| `packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts` | `upgrade` `:97` | strip `v`（falsify → 200+v 用例 RED） | 已改（✚a） |
| `packages/opencode/src/installation/version-compare.ts` | `BASELINE`/`NUM` | 全段无前导零（三处文法对齐） | 已改 |
| `packages/opencode/src/env-alias.ts` + `test/cli/env-alias.test.ts` | 表 + EXCLUDED | `FCODE_PURE` 入表（63 键）；`OPENCODE_PURE` 移出 EXCLUDED；新增 runtime-flags.ts 对齐扫描；`run()` 的 env 改为 `Record<string, string \| undefined>`（去掉两处 `as unknown as string`）；P2-4 的 `else` 风格：`installation.test.ts`（`withProcessEnv` → `setProcessEnv` helper；win32 分支改 guard clause）、`uninstall.test.ts`（`setEnv` helper）——`config.test.ts`/`tui.test.ts` 里的 `else` 是 dev 既有 helper，未动 | 已改 |
| `.github/workflows/fork-release.yml` | `:82` | 基线三段 + `fmv` 段均 `(0|[1-9][0-9]*)`；bash `[[ =~ ]]` 实测 14 个历史 fork tag 全部仍接受、3 种前导零形态拒绝 | 已改 |
| `packages/opencode/script/build.ts` | `:182` | `as any` → `as Bun.Build.CompileTarget`（仍是断言：`bunTarget` 由字符串拼出，但类型面收窄到合法字面量并集） | 已改 |
| 测试 | 第六部分 T-1…T-20 + 第 5 批 6' 清单 | | 全部已改（T-1…T-14/T-16…T-20 随第 1–4 批，T-12 后半随第 5 批）。另：T-7 `archive.test.ts` 在第 3 批推送后的 Windows CI 上 RED（输入是 POSIX 路径、被 win32 `path.resolve` 重新挂到盘符下）——fixture 改为用宿主 `path` 构造，与产品调用同形；不是 oracle 修订，是用例自身的平台假设错误 |

## 第八部分：文档更新清单

| 文档 | 要改什么 | 状态 |
|---|---|---|
| `docs/design/fork-autoupdate/detailed-design.md` | §5.3 步骤 10：Windows 主二进制 rename 失败一回滚 + 启动自愈（D-4）；步骤 11：`cleanup` 改 `attempt`（去 `Effect.ignore`）；步骤 4：staging 改 `mkdtemp` + Flock 临界区（D-3）；§5.4 `downloadToFile` 三通道；§5.5 `extractTarGz` → 实际 `tar -xzf` + `Archive.extractZip`（-LiteralPath）；§5.6 测试：`httpapi-global` 200 用例恢复说明；I_2 边界补 Windows；「流式 sha256」改为整包 + 理由 | 已改（`92c5039ba9`，随第 2 批；流式摘要按 D-7 修订为「流上计算」，非「整包」） |
| `docs/design/fork-autoupdate/architecture.md` | 流程步骤 1-6（Flock、mkdtemp、回滚）；决策「不为替换窗口做回滚」修订为「Windows 主二进制一回滚；POSIX rg/package.json 窗口保持」；`:32` 失败语义 | 已改（`92c5039ba9`） |
| `docs/design/fcode-rename/detailed-design.md` | §5.5 mdns：补 `network.ts` default 来源；新增 §5.x `scriptName`/completion；§5.2.1 `apply()` → import 即执行；`:101` 「一条 mv 无重命名」→ 重命名 | 已改（§5.5 扩写；新增 §5.5b scriptName/completion，记录 yargs 18 模板取 `$0`、help 快照 key 随之重生成；§5.2.1 改「模块 import 时即执行的别名拷贝」；§5.6 `mv` → `rename`） |
| `docs/design/fcode-rename/architecture.md` | `:158` macOS 数据目录改 `~/.local/share`；新增 `scriptName`/completion 到改名清单（调研遗漏记录） | 已改（`:158` 改「全平台 `~/.local/share`（xdg-basedir@5.1.0 无平台分叉）」；§5.5 追加修订段记录 mDNS default 来源与 scriptName/completion 两项调研遗漏） |
| `FORK_INSTALL.md` | `:193` macOS 路径；`--install-dir` 行补「卸载不清理自定义 PATH 行」；升级失败说明补「重跑」 | 已改（macOS 路径改 `~/.local/share`；`--install-dir` 行补注；「升级」节补 Windows `fcode.exe.old` 处置；「升级失败」补「重跑 `fcode upgrade`」） |
| `docs/fixes/issues-65-68-analysis.md` | #67 门禁定义改为 I-gate（文件 ∈ dir 子树）；#65 加并发不变量与 Windows 回滚 | 已改（#67 I-gate 定义随第 1 批 `87d2595202`；#65 并发/Windows 回滚不变量补入，随第 3 批提交） |
| `docs/devlog/2026-12-01-pr82-review-round.md` | 「已回写 CLAUDE.md」措辞 | 已改（两处改为「本地规则文件 `CLAUDE.md`（经 `.git/info/exclude` 排除、不入库）；仓库内规则文件是 `AGENTS.md`」） |
| `docs/devlog/2026-12-03-pr82-review-round-2.md` | 新建（含度量表） | 已改（`967bf157c1`） |
| PR #82 描述 | E2E seams 段改写（seam 已删，D-5）；`67 keys` → 63；`Closes`/`Refs` 核实后保持 `Closes #68 #67` + `Refs #66 #65`（#66 的步骤 2/3 是后续子计划，不能 Closes）；补第二轮评审修复摘要与 CI 说明 | 已改（2026-12-07 用户审过草稿后 PATCH；与 reviewer 回复 `issuecomment-7471066889` 同批发出，并已请求复审） |
| 本地 `CLAUDE.md`（不入库） | 填占位节；新增教训（见实施后） | 教训已回写 7 条（gh 默认 repo/日志端点、fork `pull_request_target` startup_failure 归因、TestClock `.live`/Flock 挂起/Die、字符串来源、门禁谓词与 first-wins 去重、PRNG 高位/lint 逐规则/宿主 path、Effect v4 API 形状）；占位节（项目名/结构/命令/风格）用户未裁决，**未填** |

---

## 决策项（2026-12-04 用户已拍板）

逐条分析（场景、根因、备选代价）见会话记录；本文档记录结论与被否决的备选，备选只在引入条件触发时重启。

| 项 | 结论 | 被否决的备选（及否决理由） |
|---|---|---|
| D-1 门禁谓词 | **a. 按插件文件 ∈ dir 子树**（几何判据，与 ESM 解析一致；一次 `load`；CONFIG_CONTENT origins 循环前预读；TUI 不扫 `plugin(s)`） | b 最小修补：修不了「项目根声明 ./.opencode/x.ts」与 CONFIG 单文件，且保留错误语义根；c 删门禁：放弃 #67 已验收收益 |
| D-2 scriptName | **改 `fcode`**（`index.ts:38/48`、`temporary.ts`、三处 describe；help 快照全量重生成；新增 `completion.test`） | 保持 `opencode`：等于放弃补全且 help 永远显示旧名，与 #66 矛盾 |
| D-3 并发 | **mkdtemp + Flock**（key `upgrade:<binDir>`，`timeoutMs: 60s`）；旧命名 `.staging-<ver>` 残留**不顺手清理**（不是本次创建的，不知谁在用） | 仅 mkdtemp：消除半写入 rename，但多窗口自动升级仍做两遍完整替换、Windows `.old` 交错 |
| D-4 park 回滚 | **(1) 失败后 `rename(.old → live)` 回滚 + (2) 启动时 live 缺失先恢复 `.old` 再 park**；`rm(.old)` 仅在 live 存在时执行；POSIX rg/package.json 窗口保持不回滚 | 仅 (2)：重跑能修，但失败后到重跑前 `fcode.exe` 不存在，用户再敲一次 fcode 会以为程序坏了 |
| D-5 env seam | **整体删除** `FCODE_GITHUB_API/DOWNLOAD`（零消费者；PR 描述的 E2E 说法不实）；真实二进制 E2E 的引入条件 = 构建期 define | `InstallationLocal` 门控：本地构建（`bun run src/index.ts`、源码构建用户）仍在攻击面 |
| D-6 `method()` 的 `.local/bin` | **a. 保持上游语义不动**；P1-11 靠 `cleanShellConfig` 块语义修、D-8 不搬 `package.json` 后共享目录污染消失；`--install-dir` 文档补一句 | b 收窄：把文档化的 `--install-dir ~/.local/bin` 打成 `unknown`（upgrade/uninstall/自动升级全部失效，文案错误）；c 收窄+安装器标记：成本最高，解决上游 20 个月未觉得需要的问题 |
| D-7 流式 sha256 | **采纳**：实测资产 76 MB；随 P1-7 重写一并做，删二次整包读取 | 不采纳：原依据的 40MB 数字错误 |
| D-8 `package.json` | **采纳，更彻底**：升级不搬 `package.json`（无运行时消费者、面向已删 npm 渠道、安装器不搬） | 按 binDir 路径决定搬不搬：多一个分支换一个无意义的不一致 |
| D-9 `latestBeta` 翻页 | **不采纳**（9 releases；引入条件 ≥80 时加翻页；draft 过滤与超时已采纳） | 采纳：100 个 release 前零收益 |
| D-10 `info()` | **删除 `info()`/`Info`**（全仓无消费者，上游遗留死接口） | 改接口去 orDie：给死代码做设计 |

---

# 附：独立审查发现与第 5 批修正方案（2026-12-04）

> 第 4 批推送后、回复 reviewer 之前，按 workflow §6.5 路径 B 的原则做了独立审查：五个只读 subagent（门禁 / 升级链路 / CLI+uninstall / 流程+文档+度量 / 对抗性），只给评审原文、本文档与 diff，不给主 agent 的自审结论。每条发现都在代码或探针上复核过；审查意见中不成立的两条（devlog r2 的 commit 引用、`pr-management` 的归类）已剔除，不列。
> 下列各项按 §7「显而易见的错误」简化路径处理：局部修 + 回归 + 文档同步；涉及契约修订的（B、C、J、K、L2）同步修订设计文档。决策 D-A～D-M 由用户于 2026-12-04 逐条拍板。

## 0'. 问题清单

| 编号 | 问题 | 位置 | 复核方式 | 决策 |
|---|---|---|---|---|
| R-1 | **T-12 记录为假**：第六部分写 `:232`/`:244` 两用例「改用 `withBinDir()`，已改」，实际未改——两用例至今无 binDir 隔离，直接在真实 `dirname(execPath)`（`~/.bun/bin`）下建 staging（残留 `.staging-EypZZI`，本机 11:51 由本轮测试产生）。reviewer P1-12(ii) 后半句未修 | `installation.test.ts:248-266` | 逐行核对 + 残留目录 | D-A |
| R-2 | **seam 测试为空**：`ignores the removed FCODE_GITHUB_*` 把 recording layer 在 body 内 `Effect.provide`，而 `Installation.use` 是 serviceUse 代理、解析外层 layer → `seen.length === 0`，`[].every()` 恒真。把 seam 加回去该用例仍绿 | `installation.test.ts:704-723` | 同形探针 `{"seen":0}` | D-A |
| R-3 | **D-4 契约测试钉不住顺序**：四条正则对「`rm(parked)` 无条件」的错误版本同样匹配（只钉方向，没钉 `liveExists` 先于 `rm`、恢复在 `else if`）——reviewer P1-8a 的原始 bug 形态它抓不到 | `installation.test.ts:688-700` | 读正则 + 代码 | D-A |
| R-4 | **门禁时序反向漏洞**：`OPENCODE_CONFIG_DIR` 永远最后处理（`paths.ts:39`），它声明的指向更早目录（全局配置 / 项目 `.opencode`）的插件，在更早目录过门禁时还不可见 → SDK 永不装。§5.1 的边界句只写了「A 声明 → B 接收」一个方向 | `config.ts:469-493` | 真实 Config layer 复现两种场景，控制组通过 | D-B |
| R-5 | **`uninstall` 可删用户自己的 PATH 行**：任一候选 profile 里有裸 `# fcode` 注释 + 下一行是用户自己的 `export PATH=`，`ownsProfile` 认领、`cleanShellConfig` 删掉那行；真块在后面的候选里不动（首个即停） | `uninstall.ts:194-198, 226-240, 262-278` | 读控制流 + 探针 | D-C |
| R-6 | `FCODE_PURE=TRUE`/`""` 让 CLI 启动即崩（`RuntimeFlags.node` 是 `Layer.orDie`）；两个读点对 `yes/on/y` 解析相反（Flag `truthy` 只认 `true/1`，`Config.boolean` 认 10 个字面量）。**预存类**（`FCODE_EXPERIMENTAL`、上游 `OPENCODE_PURE` 同样），本轮新加的 PURE 别名扩大了面 | `env-alias.ts:79`、`core/flag/flag.ts:3-6`、`effect/runtime-flags.ts:18,74` | 三条命令实测 | D-G |
| R-7 | `OPENCODE_CONFIG` / `OPENCODE_TUI_CONFIG` 单文件（评审 P1-2 明确列出）两侧都无测试；TUI 侧 `dirs` 过滤从不包含 `Global.Path.config`（dev 既有，非回归；§5.1「四种来源全部成立」只对服务端成立） | `tui.ts:203` | 读代码 | D-I / D-J |
| R-8 | `pluginFilePath` 用 `extname(source)` 猜「文件 vs 目录」：带点目录 / 无扩展名文件解析错（探针 `("/tmp/x.y", "./x.ts") → /tmp/x.ts`） | `plugin.ts:91` | 探针 | D-K |
| R-9 | 大小写：`pluginFileUnder` 无规范化（探针 `c:\users\bob` vs `C:\Users\Bob` → false）；Windows CI 绿但不覆盖 | `plugin.ts:98-106` | 探针 | D-I |
| R-10 | `fcode pr <n>` 仍 `Process.spawn(["opencode", …])` + `"Starting opencode..."`——只装 fcode 时功能上是坏的；PR 改了它的 describe 没改 body；不在设计「不改清单」 | `pr.ts:83,98,104,113` | 读代码；dev 同形 | D-D |
| R-11 | ACP `terminal-auth.command: "opencode"`——支持该扩展的编辑器会去跑官方 `opencode auth login`；只改了旁边的 description | `acp/service.ts:98,105,107` | 读代码 | D-E |
| R-12 | `--mini` UI 全是 "OpenCode"（splash 头、placeholder、"until OpenCode is restarted"）：设计文档从未分类 | `run/splash.ts:197`、`run/{footer.permission,permission.shared,footer.prompt}` | grep；设计文档无 `mini` | D-F |
| R-13 | D-6 的文档说明没写进 `FORK_INSTALL.md`（第八部分却记「已改」）；`--install-dir` 卸载后二进制与 `rg` 留在原地、Windows 注册表 PATH 从不清理，均未说明 | `FORK_INSTALL.md:75` | 读文档 | D-H / D-L5 |
| R-14 | 设计文档过期句 14 处（`fork-autoupdate/architecture.md:19,110`；`detailed-design.md:46,48,50,54,78,81,107,172,188`；`fcode-rename/detailed-design.md:67,88`；`architecture.md:128`）；本文档 §4.1 伪代码与代码相反、§5.2 乱句、§5.3 重复条；`issues-65-68-analysis.md:25`「origins 在循环前汇总」已过期 | 各文件 | 逐条读 | D-H |
| R-15 | 快照只是快照：T-2「无 `opencode.local`」靠 `toMatchSnapshot` 兜，`--update-snapshots` 会静默吞掉回归；mdns 测试直接调 `Server.listen`，yargs→resolver 链无测试（P1-4 的回归点恰在这条链上） | `help-snapshots.test.ts`、`httpapi-mdns.test.ts` | 读测试 | D-I |
| R-16 | 升级链路小项：解压失败丢 PowerShell stderr（`archive.ts` 抛了，`index.ts:275` 丢弃）；`replacement failed (UnknownError…)` 丢 fs 原因（`String(Cause.squash)` 对 tryPromise 的 `UnknownError` 不解包，`errorMessage` 同样）；`upgrade-cmd` 无 `order>0`/显式 target 用例；`beta.10 > beta.9` 无直接用例；chmod 用例无 root 守卫；分页阈值 ≥80 只在文档 | `index.ts:275,362` 等 | 探针（squash 解包） | D-I |
| R-17 | devlog 度量：新增用例 35 → 实为 **30**（installation +9 → +7）；「零新增告警」对 `installation/index.ts` 不成立（未用的 `InstallationVersion` 导入 + 2 处多余断言，都在新增行）；「两位作者」不成立（4 个分支全是 yixiao5428）；「config 38」对不上（文件 135）；`pr-standards` 归因措辞过强 | `devlog/2026-12-03-…` | `git`/`gh` 复核 | D-H |
| R-18 | 低优先级：Windows 锁键大小写；`latestStable` 不校验 channel（I_4 靠端点不靠代码）；`--mdns-domain ""` 广播空 host；sha256sums 重复条目首条胜出；残留字面量（`mcp.ts:562`、`provider.ts:927`、`httpapi/public.ts:532,534`）；prettier 10 个触碰文件未格式化（含 `httpapi-mdns.test.ts:66` 断言与 `} finally {` 同一行）；下载 body 无超时（停滞连接一直持锁） | 各处 | 各探针 | D-L |

## 1'. 现象与复现

R-1/R-2/R-3 的复现即审查方式本身：R-1 用 `fs.promises.mkdtemp` 钩子观察 staging 落点，四个用例中两个落在真实 bun 目录；R-2 把 seam 加回模块临时副本，用例仍绿；R-3 对「`rm(parked)` 无条件」的源码逐条跑四条正则，全部匹配。R-4/R-5/R-8/R-9/R-16 的探针见 §0' 表「复核方式」列。其余为读代码/读文档可确认的事实。

## 2'. 根因

- R-1/R-2/R-3：**测试的 oracle 没有被证伪过**——第 2 批写 T-12 回填时凭记忆填了「已改」而没跑 falsify；seam 测试把 layer 提供在错误的作用域（serviceUse 代理看外层）；契约测试只钉了「出现过」没钉「顺序/控制流」。这正是本地规则「每个回归测试必须 falsify」要防的三种形态。
- R-4：门禁在**循环中途**读 origins，而 origins 的完整集合要到循环结束才齐；`directories` 的固定顺序（全局 → `.opencode` → `OPENCODE_CONFIG_DIR`）让「后处理目录声明、先处理目录接收」这一方向系统性漏掉。
- R-5：P1-11 的修复把「标记下一行任意目录都删」与「首个含标记的候选即停」组合，没把「认领」的条件收紧到「安装器写入的形态」。
- R-10/R-11/R-12：第 3 批的残留扫描只 grep 了 `describe`/提示文案这一类，没 grep `Process.spawn` 的参数与 `--mini` 的 UI 字面量；设计文档对 `--mini` 没有分类，导致「改/不改」两边都没有依据。
- R-14/R-17：文档回填按「计划完成度」写，没有逐条对照代码/实测。

## 3'. 参考实现对照

算法类无。R-5 的对照实体是 `script/fm-install.py:343-350`（安装器写入的确切形态：`"\n# fcode\n" + command + "\n"`，command 为 `export PATH=<dir>:"$PATH"` 或 `fish_add_path --prepend <dir>`）；R-4 的对照是服务端 loader 的输入集合（`plugin_origins` 的全集）。

## 4'. 修复方案（按决策）

- **D-A（R-1/2/3）**：两用例加 `withBinDir()`；seam 测试改为 recording client 合进外层 `testLayer` + 显式 `expect(seen.length).toBeGreaterThan(0)`；D-4 契约加顺序断言（`liveExists()` 分支文本位于 `fs.rm(parked` 之前、恢复 rename 位于 `else if (yield* parkedExists())`）。三条先 falsify。
- **D-B（R-4）**：`loadInstanceState` 拆两遍：第一遍做配置合并（含各目录 `opencode.json(c)`）、`ensureGitignore`、自动发现合并；第二遍逐目录 `needsPluginSdk` + install。谓词不变。I-gate 的 `⇒` 方向由此完整（origins 集合 = 全集）。§5.1 边界句删除，设计文档同步。
- **D-C（R-5）**：认领与清理只认安装器形态——标记行的下一行必须是 `export PATH=` / `fish_add_path` 且路径含 `/.fcode/bin` 段（或独立 PATH 行含 `/.fcode/bin`）；裸 `# fcode` 注释不认领；`getShellConfigFile` 改为返回**全部**含标记的候选，命令流逐个清洗。D-6 的「任意目录」语义收窄为「默认安装目录」；`--install-dir` 自定义目录的 PATH 行由用户手删（与 P1-11 之前一致，文档说明）。**这是对 D-6/P1-11 决策的修订**，设计文档 §5.4 同步。
- **D-D（R-10）**：`pr.ts` 的两处 `"opencode"` 改 `process.execPath`，文案改 `Starting fcode...` / `fcode exited with code`；源码契约测试。
- **D-E（R-11）**：`terminal-auth.command` 改 `"fcode"`、label 改 `fcode Login`、`name` 改 `Login with fcode`；`agentInfo.name`/`AuthMethodID` 不动（测试钉住的身份契约）。
- **D-F（R-12）**：`--mini` 归步骤 1，本轮改 6 处字面量 + `permission.shared.test.ts` 两处断言；设计文档 §1 补「`--mini` 界面文案属步骤 1」。
- **D-G（R-6）**：不碰 core。别名表注释说明两个读点的解析面；`env-alias.test` 加 `FCODE_PURE=0` 两读点均为 false；H4 补「值必须是 `Config.boolean` 字面量之一，`TRUE`/空串会以 `SchemaError` 终止启动（预存类，`Flag.truthy` 对齐另开 issue）」。
- **D-J（R-7 TUI 侧）**：TUI 的 install dirs 加上 `Global.Path.config`（谓词已保证只在有插件文件时装）；`tui.test` 一例「全局 `tui.json` 声明路径插件 → 装进全局配置目录」。
- **D-K（R-8）**：去掉 `extname` 启发式——相对 spec 只在 content/remote（cwd）与目录 source（原样）两种情况解析；文件 source 下仍是相对的 spec（已被 `resolvePluginSpec` 规范化为 `file://`，理论不可达）返回 `undefined`。加两例。
- **D-I（R-7 server 侧 / R-9 / R-15 / R-16）**：`OPENCODE_CONFIG` 单文件 1 例；win32 下 `pluginFileUnder` 两侧小写化 + 1 例；快照测试加显式 `not.toContain("opencode.local")` + `toMatch(/^ {2}fcode /m)`；`resolveNetworkOptionsNoConfig` 三例（无 flag→undefined、flag、config）；`upgrade-cmd` 加 `order>0` 与显式 target；`beta.10 > beta.9` 直接用例；chmod 用例 `getuid()===0` 跳过；解压 stderr 与 `replacement failed` 透出原因（`errorMessage(error.cause ?? error)` 形态，探针确认解包）；分页阈值写进代码注释。
- **D-L**：L1 Windows 锁键小写化；L2 `cli/upgrade.ts` 加 `parsed.channel === current.channel` 守卫（I_4 靠代码）；L3 `--mdns-domain ""` 视为未设；L4 sha256sums 重复条目视为歧义（与安装器一致）；L5 uninstall 收尾提示补 `rg` + 文档补 Windows 注册表 PATH 与自定义目录二进制残留；L6 残留字面量三处；L7 prettier 格式化触碰文件 + 删未用导入；L8 下载 body 空闲超时（`Stream.timeoutBetween`，防停滞连接一直持锁）。
- **D-H（R-13/14/17）**：文档与度量全部修正（清单见第八部分新增行）；`pr-standards` 措辞降为「原因未定，与仓库级 `pull_request_target` 失败一致，需 admin 核查」。

## 5'. 正确性论证

- **D-B**：I-gate 的 `⇐` 仍由谓词保证；`⇒` 方向从「循环中途的 origins 前缀」变为「循环结束后的 origins 全集」，即 loader 的输入集合——`⇒` 成立。第二遍只做安装，不改配置合并语义；`deps` 的 forkScoped 生命周期不变。无回归：既有 6 个门禁用例在新时序下期望不变（R-4 回归用例对旧时序 RED）。
- **D-C**：不变量改为「删 ⇔ 该行是安装器写入的 PATH 行（标记下一行且含 `/.fcode/bin`，或独立行含 `/.fcode/bin`）」。裸注释不认领 ⇒ R-5 场景不触发；扫全部候选 ⇒ 块在任意候选都被清。代价：`--install-dir <自定义>` 的 PATH 行不再被自动删（文档说明，手删一行）。无回归：installer 形态的 8 个既有用例中「`--install-dir` 任意目录被删」一条的 oracle 随决策反转（oracle 修订，显式声明）。
- **D-K**：`pluginFilePath` 的分支与 spec 形态一一对应：`file://` → path；绝对 → resolve；相对 + content/remote → cwd；相对 + 目录 source → 该目录；相对 + 文件 source → `undefined`（不可达，fail-closed）。fail-closed 的后果是「不装」而非「错装」，与 I-gate 的保守方向一致。
- **D-L2**：`channel` 守卫加在 `compareVersion <= 0` 之后，只多排除「跨渠道」一类；stable→beta 的误升不再可能，beta→beta / stable→stable 不变。
- **D-L8**：空闲超时只约束 body 两个 chunk 之间的间隔，不约束总时长（76MB 慢速下载不被杀）；超时后流失败 → 走既有 `download failed` 路径，staging 清理、锁释放。

## 6'. 测试用例清单（第 5 批）

| 类型 | 用例 | 状态 |
|---|---|---|
| 修改 | R-1：`fails when the checksum entry is missing` / `…checksums file cannot be downloaded` 加 `withBinDir()`；新增源码契约 `every upgrade() test isolates binDir`（每个调 `upgrade()` 的用例体都含 `withBinDir()` 或 `defineProperty(process, "execPath")`）+ `afterAll` 泄漏检查 | 已改（契约 falsify：去掉一处隔离 → RED；`afterAll` 单独对无隔离用例**不红**——清理成功时不留残余，真正钉住的是源码契约） |
| 修改 | R-2：`ignores the removed FCODE_GITHUB_*` 改为 recording 合进外层 layer + `seen.length > 0` + 源码契约（`index.ts` 不含 `FCODE_GITHUB`） | 已改（falsify：加回 seam → 契约用例 RED。第一版只改了 recorder/`seen`，falsify **不红**——seam 在模块求值期读 env，body 里事后设 env 观察不到；补源码契约后才可证伪） |
| 修改 | R-3：D-4 去掉只钉方向的两条正则，改为 `if (yield* liveExists()) { yield* attempt(() => fs.rm(parked` 与 `else if (yield* parkedExists()) { … fs.rename(parked, live)` 两条顺序/控制流断言 | 已改（falsify：`rm(parked)` 改无条件 → RED；原四条正则对同一错误版本全部匹配，见 §1'） |
| 回归 | R-4：`OPENCODE_CONFIG_DIR` 的 `opencode.json` 声明 `../<global>/x.ts` → 装进全局目录（`installs into the GLOBAL config dir when a later-processed OPENCODE_CONFIG_DIR declares a plugin there`） | 已加（RED 已验证：一遍版对同形场景不装） |
| 回归 | R-5：裸 `# fcode` + 用户自己的 `export PATH="$HOME/bin:…"` → 不认领、不改写；标记 + 两个候选都有块 → 两个都清；标记下一行 `export PATH=~/.local/bin` **不再被删**（oracle 修订，随 D-C） | 已加 3 例（`leaves the marker block alone when its PATH line names another directory`、`does not claim or rewrite a profile whose marker is a bare comment`、`cleans every candidate that carries a block, not just the first`）；既有 `--install-dir` 正例按 D-C 反转为负例（oracle 修订） |
| 回归 | R-6：`FCODE_PURE=0` → `Flag.OPENCODE_PURE === false` 且 `RuntimeFlags` 解码为 false | 已加（`env-alias.test`：`FCODE_PURE=0/1` 两读点一致；探针另证 `Config.boolean` 认 10 个字面量、`Flag.truthy` 只认 `true/1`——`yes/on/y` 两读点相反属预存类，按 D-G 只记录不修） |
| 回归 | R-7：`OPENCODE_CONFIG` 单文件声明 `./p.ts`（文件目录 = `OPENCODE_CONFIG_DIR`）→ 装；TUI 全局 `tui.json` 声明 → 装进 `Global.Path.config` | 已加 2 例（`installs the plugin SDK for a path plugin declared by an OPENCODE_CONFIG single file`——`Flag.OPENCODE_CONFIG` 是模块级快照，用 `Object.defineProperty(Flag, …)` 设并在 finally 还原；`tui: installs the plugin SDK into the global config dir for a globally declared path plugin`——对旧 `dirs` 过滤 RED） |
| 回归 | R-8：`pluginFilePath("./x.ts", "/tmp/x.y")` → `/tmp/x.y/x.ts`；相对 spec + 目录 source → 该目录；相对 spec + 文件 source（理论不可达）→ `undefined` | 已加（`test/config/plugin.test.ts`，8 个纯函数用例；R-8 用例对 `extname` 版 RED） |
| 回归 | R-9：大小写折叠只在 win32/darwin（用例按 `process.platform` 写期望；POSIX 上不折叠） | 已加（纯函数用例；CI 的 Windows 分片覆盖 win32 分支） |
| 契约 | R-10/11/12：`pr.ts` 不再 spawn 字面量 `opencode`；ACP `terminal-auth.command` 为 `fcode`；`--mini` UI 文案为 `fcode` | 已加（`test/cli/rename-residue.test.ts` 3 例 + ACP 既有用例补 `command: "fcode"` 断言 + `permission.shared.test` 两处期望；falsify：6 个源文件回退到 HEAD → 5 RED） |
| 回归 | R-15：快照显式断言（`not.toContain("opencode.local")`、usage 行名 `fcode`、serve/web 无 `--mdns-domain` default）；`resolveNetworkOptionsNoConfig` 四例 | 已加（falsify：恢复 yargs `default` → 显式断言 RED） |
| 回归 | R-16：解压非零退出文案含 stderr 片段；`replacement failed` 文案含 fs 原因片段（fixture：binDir 内以 `rg` 名字占位的**目录**）；`order>0`、显式 target、`beta.10>beta.9`；chmod 用例 root 守卫 | 已加（`a failed rename reports the filesystem reason`——断言 `not.toContain("UnknownError")` + fs 原因正则；`upgrade-cmd` +2；`version-compare` +1；chmod 用例 `getuid()===0` 时 skip 并断言文案） |
| 回归 | D-L：L1 锁键大小写（纯函数）；L2 stable 遇 `/latest` 返回 beta tag → 不装；L3 `--mdns-domain ""` → 视为未设（resolver 返回 `undefined`，发布时回落 `fcode.local`）；L4 sums 重复条目 → `ambiguous checksum`；L8 body 停滞 > 空闲超时 → `download failed`、live 未动、staging 已清 | 已加（L1 `upgradeLockKey folds case on win32 and nowhere else`；L2 `upgrade.test` +2（stable 不跨渠道 / beta 不跨渠道）；L3 `network-resolver.test` 空串例；L4 `refuses an ambiguous sha256sums.txt`；L8 `a stalled download body fails on the idle timeout`——TestClock 驱动，三层嵌套 Exit 剥两层；各自 falsify RED） |
| 回归 | CI `unit (windows 2/3)` @ `87402638ae`：L1 给产品加了 `upgradeLockKey`（win32 小写化）后，锁用例预持的仍是 `upgrade:${path.resolve(binDir)}`——runner 临时目录 `C:\Users\RUNNER~1\…` 含大写，两把不同的锁，升级没等、「无 staging」断言失败（Linux 不折叠，本地不可复现）。用例改经 `Installation.upgradeLockKey`；加源码契约「本文件每个 `Flock.acquire` 都经 `upgradeLockKey`」 | 已加（`cf662bb321`；falsify：换回旧派生 → 契约用例 RED）。教训：改 key 派生必须沿**所有** `acquire` 调用点同步，测试侧的预持也是调用点 |
## 7'. 代码更新清单（第 5 批）

| 文件 | 改动 | 状态 |
|---|---|---|
| `packages/opencode/test/installation/installation.test.ts` | R-1/R-2/R-3/R-16 修正与新增 | 已改（+7 用例：源码契约、ambiguous sums、stalled body、锁键、rename 原因文案；两用例补隔离；seam 用例重写；D-4 顺序契约） |
| `packages/opencode/src/config/config.ts` | D-B 两遍扫描 | 已改（第一遍合并全部来源，第二遍逐目录门禁+安装；`contentOrigins` 预读随之删除） |
| `packages/opencode/src/config/plugin.ts` | D-K 去 `extname`；D-I win32 大小写折叠 | 已改（`foldCase`：win32/darwin 小写化两侧；相对 spec 只认 content/remote 来源，其余 `undefined`） |
| `packages/opencode/src/config/tui.ts` | D-J install dirs 含 `Global.Path.config` | 已改（`dirs: result.plugin?.length ? unique([Global.Path.config, ...dirs]) : []`） |
| `packages/opencode/src/cli/cmd/uninstall.ts` | D-C 认领/清理/全部候选；L5 提示补 `rg` | 已改（`RemovalTargets.shellConfigs: string[]`；`blockAt`：标记行 + 下一行为指向 `/.fcode/bin` 的 PATH 命令；`ownsProfile` = 存在块或独立 `/.fcode/bin` 行；逐候选 `cleanShellConfig`；`getShellConfigFile` 保留为首个候选的兼容导出） |
| `packages/opencode/src/cli/cmd/pr.ts`、`src/acp/service.ts`、`run/{splash,footer.permission,permission.shared,footer.prompt}` | D-D/D-E/D-F 文案与 spawn 目标 | 已改（`process.execPath`；ACP `command: "fcode"`/`Login with fcode`/`fcode Login`；`--mini` 6 处字面量；身份字段 `agentInfo.name`/`AuthMethodID` 不动） |
| `packages/opencode/src/installation/index.ts` | R-16 stderr/原因透出；L1 锁键（`upgradeLockKey`）；L4 sums 歧义；L8 `Stream.timeoutOrElse` 60s body 空闲超时；分页阈值注释；删未用导入 | 已改（`reason()` 解包 `UnknownError.cause`；解压失败抛 `extraction failed: <stderr>`；`download stalled`） |
| `packages/opencode/src/cli/upgrade.ts` | L2 channel 守卫 | 已改（`parsed.channel !== current.channel` → 不升级） |
| `packages/opencode/src/cli/network.ts` | L3 空串视为未设 | 已改（`mdnsDomainExplicitlySet ? mdnsDomainArg.trim() || undefined : config ?? arg`） |
| `packages/opencode/src/cli/cmd/mcp.ts`、`src/provider/provider.ts`、`src/server/routes/instance/httpapi/public.ts` | L6 残留字面量 | 已改（占位/示例文案与 httpapi `title`/`description`） |
| `packages/opencode/src/env-alias.ts` | D-G 注释 | 已改（两个读点的解析面说明） |
| 全部触碰文件 | L7 prettier | 已改（34 个代码/测试文件全部通过 `prettier --check`；6 个 `.md` 在 HEAD 就不过 prettier，仓库不强制 markdown 格式化，未重排） |
| 测试 | 第六部分清单 | 全部已改（+32 个用例声明：installation +7、plugin +8、network-resolver +4、rename-residue +3、uninstall/upgrade/upgrade-cmd/config 各 +2、tui/version-compare 各 +1；另 3 个既有用例的断言/期望被修改） |

## 8'. 文档更新清单（第 5 批）

| 文档 | 改动 | 状态 |
|---|---|---|
| `FORK_INSTALL.md` | D-6 说明（`--install-dir ~/.local/bin` 视为 curl 安装，upgrade/uninstall 可用）；D-C 之后自定义目录 PATH 行手删；卸载后二进制与 `rg` 残留；Windows 注册表 PATH 不清理 | 已改 |
| `docs/design/fork-autoupdate/architecture.md` | `:19` beta 过滤改文法；`:110` 删 userAgent；H5 翻页口径；超时声明改为「请求（标头）30s，body 空闲超时」 | 已改 |
| `docs/design/fork-autoupdate/detailed-design.md` | `:46/50/54` 文法；`:48` channel 判定；`:78` 删 `info()` 调用方；`:81` prerelease 字段非过滤；`:107` `.old` 处置；`:172` 两文件；`:188` 删 E2E seam；L8 空闲超时；锁键大小写；sums 歧义 | 已改 |
| `docs/design/fcode-rename/architecture.md` | `:128` release note 口径；§1 补 `--mini` 属步骤 1；§5.4 uninstall 规则改 D-C 形态；H4 补 PURE 值域 | 已改 |
| `docs/design/fcode-rename/detailed-design.md` | `:67` 删不存在的 CI 脚本；`:84` uninstall 块语义改 D-C；`:88` 删 userAgent | 已改 |
| `docs/fixes/issues-65-68-analysis.md` | `:25`「循环前汇总」改两遍扫描；#65「rg/package.json 窗口」改「仅 rg」 | 已改 |
| 本文档 | §4.1 伪代码对齐代码；§5.2 乱句；§5.3 重复条；第六部分 T-12 行改真；T-19 行改「无独立测试，由既有 oracle 覆盖」；T-13 行「8 用例全 RED」改 5；第七部分补漏列文件 | 已改 |
| `docs/devlog/2026-12-03-pr82-review-round-2.md` | 度量实测（30 / +7 / 60 文件）；「零新增告警」改口；`pr-standards` 措辞降级、删「两位作者」；「config 38」改 135；补第 5 批与独立审查一节 | 已改 |
| PR 描述草稿 | #67 段「same scan as the loader」改 `pluginFileUnder` + 两遍扫描；删「Draft until reviewed」；「5 tests」→ 8；uninstall 规则改 D-C；补第 5 批（独立审查）摘要；CI 一节如实写 Windows 锁键补修与 linux upstream flake（#119） | 已改（2026-12-07，同上） |

## 决策项（2026-12-04 用户已拍板，第 5 批）

| 项 | 结论 | 被否决的备选 |
|---|---|---|
| D-A 测试修正 | **a.** 补 `withBinDir` + recording 外层 + 顺序契约 | b D-4 改行为测试（`process.platform` hack，Windows 锁语义模拟不出） |
| D-B 门禁时序 | **a.** 两遍扫描 | b 只改文档边界句（`OPENCODE_CONFIG_DIR` 常见用法持续漏装） |
| D-C uninstall | **a.** 只认安装器形态（标记下一行含 `/.fcode/bin`）+ 扫全部候选 | b 任意目录 + 扫全部（用户手写 PATH 仍可被删）；c 维持现状 |
| D-D `fcode pr` | **a.** `process.execPath` | b 归步骤 3 |
| D-E ACP auth | **a.** 只改 command/文案，身份契约不动 | b 全部不动 |
| D-F `--mini` | **b.** 归步骤 1，本轮改 | a 归步骤 3（推荐项，被否：用户选择与 CLI 文案同批改齐） |
| D-G PURE 解析 | **a.** 不碰 core：测试 + 文档 | b 对齐 `Flag.truthy`（单独 issue）；c 只声明 |
| D-H 文档范围 | **a.** 全部修正 | b 只改直接相关 |
| D-I 测试补齐 | **a.** 全部 | b 只补评审点名的 |
| D-J TUI 全局 | **a.** 本 PR 修 | b 记已知缺口 |
| D-K isFile 判定 | **a.** 去掉 `extname` 启发式 | b 维持只加注释 |
| D-L 低优先级 | **L1–L8 全做** | — |
| D-M 节奏 | **a.** 全部作第 5 批，先文档后实施 | b 分两批 |

## 第三轮收尾（Round 3，2026-12-13）

本轮基线为 `7cd3ec3112`。以下结果来自 Linux 上的本地验证，使用 Bun 1.4.5。

| 范围 | 修复与回归检查 |
|---|---|
| C1、C2、C7 · #67 | 自定义工具可独立触发 SDK 安装。组织配置、托管目录与 macOS 偏好全部合并后再检查插件来源。服务端和 TUI 按规范化路径去重，根目录也能正确匹配。两种构建均注入插件包版本。 |
| C3、C8 · #66 | 本地 MCP 识别 `fcode` 和 `opencode` 的命令名与安装路径（且置于 `mcp.environment` 之前，保留显式用户覆盖优先）。卸载时整块移除缩进的 PATH 配置，保留相似目录、独立注释和原有换行。 |
| C4、C6、C9、C10 · #65 | 指定目标跳过 `latest()`。稳定版响应校验标签和渠道，无参数升级拒绝跨渠道。先校验原始版本再移除一个 `v`，重复前缀在下载前被拒绝。HTTP 非法输入返回 400，成功返回规范化版本。 |
| C5、P2 · #65 | 传输失败、停滞或中断时先关闭写入器再删除文件。Linux 测试核对文件描述符与 staging 清理。发布元数据和校验文件正文各限时 30 秒。macOS 与 Windows 锁键统一折叠大小写，Windows 替换窗口保护旧程序。 |
| Part 2 · L1–L4 | CLI、TUI 和会话结束页共用四行 24 列 `fcode` 字标，`--mini` 进出均显示 F。更新终端标题、通知、错误、权限、命令提示以及侧边栏底部 `fcode` 双色标识（`sidebar/footer.tsx` 与 `routes/session/sidebar.tsx`）。保留 ACP 身份、配置文件名、声音包 ID、上游服务和 Go 图案。 |

`./packages/sdk/js/script/build.ts` 成功，仅更新旧版 SDK 的 `ServerConfig` 描述。生成器报告 `@hey-api/sdk` 的 `instance` 选项已弃用。`packages/client` 中 `bun run generate` 成功且没有跟踪文件变化。client、core、tui、opencode 四个包的 `bun typecheck` 均以 0 退出。

| 验证 | 通过 | 跳过 | 失败 | 其他输出 |
|---|---:|---:|---:|---|
| core `test/global.test.ts` | 2 | 0 | 0 | 3 次断言 |
| TUI 全套，51 个文件 | 256 | 4 | 0 | 8 个快照，3121 次断言 |
| opencode 指定的 16 个文件及 `local-command.test.ts`、`ui-logo.test.ts` | 319 | 3 | 0 | 34 个快照，9449 次断言 |
| Python `fork_install_test.py` | 15 | 0 | 0 | `Ran 15 tests`，`OK` |

TUI 的 4 个跳过项来自已有的文件树和输入历史测试。opencode 的 3 项仅在 Windows 上运行。额外将两个禁用自动更新的环境变量都设为 `1` 后重跑 `upgrade.test.ts`，11 项全部通过。沙箱首次阻止本地监听、子进程管道和 XDG 写入，允许访问并隔离临时目录后完成验证。未在 Windows 或 macOS 上实跑。

fast-check 使用固定种子。shell 清理为 `82066`，200 轮。插件路径为 `82067`，250 轮。已有版本比较测试以 `0x666d` 为基准，生成 100 个样本并检查 2000 组三元组。TUI 随机树测试覆盖 `5000` 至 `5059` 共 60 个种子。

`git diff --check` 通过。`git status -sb` 中唯一的未跟踪文件为原有的 `packages/opencode/config.json`，SHA-256 与工作前一致。

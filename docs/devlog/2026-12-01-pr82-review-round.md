# PR #82 评审修复轮：升级链路、构建面、安装器、plugin 门禁

> 对应 lihaokun 2026-11-28 的 CHANGES_REQUESTED 评审（P1 ×7、P2 ×6、P3 ×1）。
> 分支 `fixes/issues-65-68-analysis`，评审轮提交 `4965fe70af`..`0495240728`（含合并 `origin/dev` 的 `4160c29129`）。
> 决策记录见会话：D1 移除门禁 / D2 恢复默认自动装 / D3 删 bin shim / D4 删 `ALWAYS_NOTIFY_UPDATE` / D5 改 nix+Docker 路径 / D6 merge 不 rebase。

## 做了什么

| 评审项 | 修复 | 提交 |
|---|---|---|
| P1-1 Windows `.old` orDie 必炸；失败路径漏清 staging | `Effect.ensuring(cleanup)` 兜底全部退出；末尾 `rm .old` 删除，改为下次 Windows 升级开头 ignore-删；chmod 按文件名且 ignore | `4965fe70af` |
| P1-6 autoupdate 未配置变为仅提示 | 恢复上游语义 `!== "notify"` 即自动装 patch | 同上 |
| P2-1 `v` 前缀 → `vv` URL | `upgrade()` 内 strip | 同上 |
| P2-2 `-beta.0` 判 stable | `match[4] !== undefined` | 同上 |
| P2-3 本地版本误报 already installed | 仅 `current` 可解析时比较 | 同上 |
| P2-4 uninstall 误删官方 PATH | 只匹配 `# fcode` / `.fcode/bin` | 同上 |
| P2-6b `"unknown"` 被静默吞 | `method === "curl"` 才执行，否则通知 | 同上 |
| P2-6c `ALWAYS_NOTIFY_UPDATE` 无消费者 | flag.ts + env-alias.ts 删除；env-alias 加反向检查 | 同上 |
| P1-2 `bunTarget` 丢 baseline/musl；bin 指向不存在文件；lock 残留 fmcode | 后缀同源推导；bin 字段 + shim 删除（含 core 的）；lock 手工只删两个 bin 块 | `0c854c4c5e` |
| D5 nix/Dockerfile 仍引用 opencode 路径 | 改 fcode；nix-eval 不构建，标注未验证 | 同上 |
| P1-4 安装器未适配 | `fm-install.py` + 测试适配 `fcode-*` / `~/.fcode`；PATH 标记 `# fcode` | `78c8518f07` |
| P1-3 / P1-7 文档 | release notes 以 dev 安装器 heredoc 为底；`AGENTS.md:7`；迁移节 | 同上 + 本批 |
| P1-5 plugin drift 门禁 fail-closed | 删除脚本与 CI 步骤；#67 不变量收窄为运行时 `.js`；#116 跟踪方案 3 | `0495240728` |
| P2-5 插件扫描边角 | 门禁复用 `ConfigPlugin.load`；config 声明的路径插件纳入 | 同上 |
| P3 标题 fmcode | `gh api PATCH` | — |

## 关键决策与发现

- **`.old` 的真实时序**（P1-1）：Windows 上 `process.execPath` 指向的就是被改名后的 `.old`（当前进程映像），所以不仅"本次末尾删不掉"，**下次**升级的 `binDir/fcode.exe` 其实是新文件、`.old` 仍被本次进程持有——直到用户重启 fcode。原注释"下次启动清理"是假的（代码里没有启动清扫）。现方案：下次升级开头 ignore-删，此时持有者通常已退出；若仍被占用则忽略，随后 rename 会报错。**未验证面**：真实 Windows 运行中 exe 的锁定行为，CI 的 fixture 不是当前进程。
- **`bun.lock` 不能整体重锁**：本机 `bun install`（非 frozen）会把 `@octokit/*`、`ajv-keywords`、`zod-to-ts` 的 hoisting 全部翻转（~200 行），且 **HEAD 的 lockfile 本身也有此漂移**（本地规则文件记过的 `.bun` store 残留类问题；仓库内规则文件是 `AGENTS.md`，本地 `CLAUDE.md` 不入库）。改为手工只删两个 workspace bin 块，`--frozen-lockfile` 验证通过，resolved 包集合不变。
- **迁移配方是错的**（评审没提）：PR 原稿 `mv opencode-dev.db* ~/.local/share/fmcode/` 保留 `-dev` 文件名，但 release channel 改成 `latest` 后运行时读 `opencode.db` → 照做会得到空历史。已改为重命名 + `-wal`/`-shm` 同行；设计文档 §6 同步修订并注明原因。
- **drift 门禁的漂移性质实测**：`.js` 与 npm 1.18.31 完全一致，仅 `index.d.ts` 因 #97 漂移；#97 在 merge-base 里，不是合并冲突。这决定了 D1 的选项不是"修一下门禁"而是"移除"。
- **symlink 边角不可复现**（P2-5 前半）：实测 `Glob.scan` 对 `{plugin,plugins}/*.ts` 模式在 `follow=false` 下也会产出文件 symlink 与顶层目录 symlink，与 `ConfigPlugin.load` 结果一致（唯一差异是悬空 symlink 两种都会产出）。所以该用例是回归守卫而非 RED；改用 `ConfigPlugin.load` 的理由是"与 loader 同一份扫描"，注释如实写明。
- **tui.ts 的安装门禁发生在 layer 构建期**：按当时的 `OPENCODE_CONFIG_DIR`/cwd 决定，所以测试必须在 body 内设好 env 后再编译 layer——`testEffect(layer)` 会在 body 之前构建 layer，先踩了这个坑。
- **安装器对存量 release 的兼容**：决策 (a) 只认 `fcode-*`；老 tag 的 release notes 钉的是老安装器 URL，`--version <老tag>` 用户用那个。
- **安装器默认 `autoupdate:false` 保持不变**（D2 只恢复程序默认值）；文档说明"保守选择，可改回 true"。

## CI 第一轮回归抓到的问题（2026-12-01）

- **Windows 1/3 红**：`.old` 用例的 `rm(fcode.exe.old)` 以裸 `SystemError(EISDIR)` 逃出——`Effect.promise(...).pipe(Effect.ignore)` **不吞 defect**（promise 拒绝在 `Effect.promise` 里是 Die，`Effect.ignore` 只丢 failure）。这是我在 P1-1 第一版修复里引入的同类缺陷（本意是"忽略失败"，实际只在 Linux 上没触发）。修法：本地 `attempt` helper（`Effect.promise → Effect.exit → Effect.asVoid`）替换全部 5 处 `Effect.ignore`（含 PR 原版 `downloadToFile` 里两处潜在的）。同一 shard 后续 `lsp.spawn` 30s 超时与 `mcp session recovery` `uv_spawn EUNKNOWN` 两个无关用例的失败疑为该逃逸 defect 的连带（时序上紧随其后），待下一轮 CI 确认。
- **Windows 1/3 第二轮仍红（同一用例，新断言）**：`Cause.hasDies` 为真——`fs.rename(live → parked)` 的拒绝以 Die 逃出。根因是**上一条的同族但更深一层**：`Effect.promise(...).pipe(Effect.mapError(...))` 对 promise 拒绝无效（拒绝是 defect，mapError 只管 failure），所以 `upgrade()` 里"cannot park / replacement failed / cannot create staging / staging directory unreadable / cannot read downloaded asset / cannot close"这些 typed 错误**对真实 fs 拒绝全部不可达**，设计文档"无异常逃逸"的退出覆盖声明一直是假的；PR 原版的测试没抓到是因为 Linux 上 rename 都成功。修法：6 处带 mapError 的 `Effect.promise` 改 `Effect.tryPromise`，并新增 Linux 可复现的回归（binDir 是文件 → mkdir 拒绝 → 必须是 `UpgradeFailedError("cannot create staging directory")` 且无 Die；RED 已验证）。
- **Windows 3/3 红**：`Prepare ripgrep` 步骤下载 `ripgrep-15.1.0-x86_64-pc-windows-msvc.zip` 得 HTTP **618**（GitHub 侧反爬/限流码），`filterStatusOk` 抛错——基础设施抖动，与本 PR 无关，重跑即可。
- Linux 1/3 第一次（与 9 个包的 turbo test 并行时）出现 `test/cli/run/*` 3 个用例失败，之后同树连跑两次全绿、单独跑全绿；PR 未触及 `test/cli/run`。属已知的子进程测试在负载下的抖动。

## 度量

| 指标 | 数值 |
|---|---|
| 评审轮新增代码行（非文档） | ~800 |
| 评审轮修改/删除代码行 | ~580 |
| 评审轮涉及文件 | 34（代码 29 + 文档 5） |
| 新增测试用例 | 25（installation 4、cli/upgrade 9、uninstall 5、version-compare 1、config 门禁 3、tui 门禁 2、env-alias 1；安装器 15 个 Python 用例为 fixture 改名） |
| 受影响套件测试通过 | 314/314（opencode 包 installation/cli/config/server 子集）+ 安装器 Python 15/15 |
| 全量 typecheck | 30/30（`--force`） |
| 修复 bug 数 | 13（评审 13 项全部）+ 3 项评审未提（迁移配方、nix/Dockerfile、core 死 bin） |
| 每个 bug 的 RED 验证 | 11/13 有 RED（symlink 与 `.old` 两例 Linux 上恒过，已标注） |
| 迭代轮次 | 设计决策 1 轮（D1–D6）+ 实施 6 批 |

## 经验教训（已回写本地规则文件 `CLAUDE.md`；它经 `.git/info/exclude` 排除、不随 PR 提交，仓库内规则文件是 `AGENTS.md`）

- `bun install` 非 frozen 在本仓库会重排 hoisting，且基线 lockfile 本身就带漂移；改 workspace 元数据时手工最小编辑 lock 并用 `--frozen-lockfile` 验证。
- 用 glob 模式判断"文件是否存在"类门禁时，先用实际 pattern 实测 symlink 行为，再决定是否需要 `symlink: true`；评审意见里的"会被跳过"未必对当前 pattern 成立。
- 在 Effect layer 构建期读 env 的门禁，测试要在 body 里先设 env 再 `Effect.provide(编译好的 layer)`；`testEffect(layer)` 的 layer 先于 body 构建。
- Effect 测试里 `console.log` 被吞、`Bun.write` 到 `/tmp` 在测试进程里不可见——要暴露调试值就抛 Error 让用例失败。

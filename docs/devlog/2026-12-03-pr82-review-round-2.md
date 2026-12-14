# PR #82 第二轮评审修复：升级并发/回滚、plugin SDK 门禁语义、CLI 入口改名

> 对应 lihaokun 2026-12-03 的 CHANGES_REQUESTED 评审（P1 ×12、P2 ×4 组，评审 head `6cf6b8e440`）。评审正文分两段：前半是第一轮（2026-11-28）意见的回执，后半才是本轮新发现。
> 分支 `fixes/issues-65-68-analysis`，本轮提交 `97c06ec331`..`967bf157c1`。
> 修正方案（§7.1 八部分，含决策 D-1～D-10 与逐项 RED/falsify 记录）：`docs/fixes/installation-fix-pr82-review-r2.md`。本文只记过程与度量，不重复方案内容。

## 做了什么

| 批次 | 评审项 | 修复 | 提交 |
|---|---|---|---|
| 0 | 流程 | 先出 §7.1 修正方案并推到分支供用户在 GitHub 上审；10 个决策项逐条列出分析/推荐/备选代价，用户逐条拍板 | `97c06ec331`、`92bf642105`、`7728bba00c` |
| 1 | P1-1/2/3、P2-2a/b | plugin SDK 门禁谓词从「声明配置文件 ∈ dir」改为「**插件文件 ∈ dir 子树**」（`ConfigPlugin.pluginFileUnder`，config/tui 共用）；`OPENCODE_CONFIG_CONTENT` 的 origins 在循环前预读、只喂门禁（不提前 merge，避免翻转 first-wins 去重的 scope）；`Effect.promise+catch` 死代码改 `tryPromise+catch`；TUI 门禁删掉自动发现扫描 | `87d2595202`、`cf5eeeaaf3` |
| 2 | P1-6/7/8a/8b/9/10、P2-3、✚a/✚c、D-7/D-8/D-10 | `Flock("upgrade:<binDir>")` 临界区 + `mkdtemp` 私有 staging；`downloadToFile` 三处写盘错误进 typed 通道 + 流式 sha256；Windows park 回滚 + 启动自愈；`Expand-Archive -LiteralPath` + 引号 doubling；删 `FCODE_GITHUB_*` seam；三处文法禁前导零；draft 过滤 + 30s 超时；sums 锚定 64-hex 大小写不敏感；topDir 唯一；不搬 `package.json`；删 `info()/Info` 等死接口；`latest()/method()` 失败在手动命令里报告而非抛栈；本地版本新于 latest 的文案；httpapi handler strip `v` | `92c5039ba9`（设计文档）、`884b470d45` |
| 3 | P1-4/5/11、P1-12iii/iv、D-2/D-6 | `scriptName("fcode")`（`PROGRAM` 常量）+ 全部用户可见 `opencode <cmd>` 文案；mDNS default 唯一来源化（去 yargs default，`MDNS.DEFAULT_DOMAIN`）；uninstall 行级认领 + 标记块清理 + `Global.Path.home`；macOS 数据目录文档改 `~/.local/share`；help 快照重生成 | `44e42393ce` |
| 4 | P1-12（T-7 Windows CI）、P2-1、P2-4 | `archive.test.ts` fixture 改用宿主 `path` 构造（第 3 批推上去后 Windows CI 抓到的用例自身平台假设错误）；`FCODE_PURE` 入别名表 + `runtime-flags.ts` 对齐扫描；`else` → early return；devlog「已回写 CLAUDE.md」措辞；fork-autoupdate 设计文档的 `betaNumber` 不变量、`extractTarGz`、流式摘要、httpapi 200 用例四处同步；`serve`/`debug info`/`pr`/`github`/`run` 横幅与提示里残留的 `opencode` 一并改名 | `967bf157c1` |

### 本轮踩到的坑（按时间）

- **门禁调用点丢了 `yield*`**：`if (needsPluginSdk(...))` 把 Effect 对象当布尔（恒真），每个目录都装——第一轮自测当场抓到。
- **CONFIG_CONTENT origins 提前 merge 会翻转去重优先级**：`deduplicatePluginOrigins` 是 first-wins，把 content 声明的同身份插件提前合并会让它压过文件声明的、改写其 scope。改为只喂门禁的局部列表。
- **第一轮的两个正例 fixture 编码了旧谓词**（插件文件在 configDir 外、断言「装进 configDir」）——按新语义改为负例/把文件移入，在修正方案文档里作为 oracle 修订显式声明（workflow §5.4）。
- **TestClock 把自己困住几十轮**：`testEffect(layer).effect` 跑在 TestClock 上，`Effect.sleep`/`Effect.timeout` 永不触发；锁等待类测试必须用 `.live`。更隐蔽的是 `Effect.timeout` 包 `Flock.effect` 在裸 runtime 下也永久挂起（Flock 的 acquireRelease 内部有它自己的定时器语义）——只用 Flock 自己的 `timeoutMs` + `Effect.exit`。
- **Flock 超时是 Die**：`Effect.mapError` 看不到，要 `Effect.exit` + `Cause.squash`。
- **`bun test --shard` 在 Windows CI 上把 `archive.test.ts` 分到第 2/3 片**：用例把 POSIX 路径喂给宿主 `path.resolve`，在 win32 上被重新挂到盘符 cwd 下。用例自身的平台假设错误，不是产品 RED——fixture 改成与产品调用同形（宿主 `path`）。
- **lint 基线对比抓到自己的 3 条新告警**（第 3 批：mdns 测试两处多余 `!`、uninstall 测试一个未用参数；第 4 批：env-alias 测试三处断言）——全部修掉，对比法有效。
- **`pr-standards` 工作流在 fork 上自 2026-12-03 起对所有 PR `startup_failure`**：排查结论是 fork 仓库级的 Actions 问题（见下「CI」节），与本 PR 无关；上游同款工作流同一分钟正常运行。

## 验证

- 每个修复都有 RED→GREEN；可证伪的都做了 falsify（把修复回退，对应用例必须红）。逐项记录在修正方案文档第六部分。
- 第 4 批推送前的全套回归（fixture 冻结，运行前后 hash 一致；运行期间只改了修正方案文档这一个 `.md`）：opencode 包三 shard **4363 pass / 0 fail / 28 skip / 1 todo**（97+96+96 = 289 文件），`bun turbo typecheck --force` **30/30**，安装器 Python **15/15**。第 5 批（独立审查修正）之后的终态见下文「第 5 批验证与度量」：**4393 / 0 fail**。
- 受影响套件单独复跑（第 4 批推送时）：installation 23、config 135、tui 37（+3 skip）、env-alias 8、uninstall 8、completion 2、help 快照 34、mdns 4、httpapi-global 5、upgrade-cmd 3、archive 2、serve 5、error 6、run 套件 232、provider 104。
- lint：每批与 HEAD 基线逐文件对比。（独立审查 R-17 更正：第 2 批的 `installation/index.ts` 实际留下 1 条未用导入 `InstallationVersion` + 2 处多余断言，第 5 批清掉；第 5 批后 31 个触碰文件 77 条告警 vs 基线 78，无新增。）
- **CI**：第 1–3 批推送后 `test` 工作流的 6 个 unit shard 里只有 Windows 2/3、3/3 红（且都只因 `archive.test.ts` 两条用例，第 4 批已修），其余 typecheck / e2e ×2 / storybook / nix-eval 全绿。`pr-standards` 自 2026-12-03 01:40Z 起在本 fork 对**所有** PR 事件 `startup_failure`（4 个分支，均为同一作者；同为 `pull_request_target` 的 `pr-management` 有 1 次同形失败），最后一次成功是 12-02 08:47Z；工作流文件在 dev 与分支上完全相同、YAML 合法、同一 action pin 在上游同一分钟正常、GitHub 状态页的两起 Actions 事故（12-02 16:26–20:51Z、12-04 01:00–02:30Z）都被首次失败时间排除——**原因未定**，现象与仓库级 `pull_request_target` 失败一致，需仓库 admin（lihaokun）在 Settings → Actions 核查；本 PR 不改工作流去绕它。（独立审查 R-17 更正：原文「两位作者」不成立，「判为配置问题」措辞过强。）
- **未验证面**（如实）：真实 Windows 运行中 `fcode.exe` 的 park 回滚/自愈时序（CI fixture 不是当前进程；仅源码契约测试 + unix 边界用例）；60s 锁等待超时路径（Flock 选项不可注入，仅契约）；nix `installPhase`（nix-eval 只求值）；beta 渠道与 TUI 事件分支 E2E。

## 度量

| 指标 | 数值 |
|---|---|
| 新增代码行（非文档，`6cf6b8e440..HEAD`） | ~1470（含测试） |
| 修改/删除代码行 | ~490 |
| 涉及文件 | 60（代码+测试 51、文档 9——含本 devlog） |
| 新增测试用例（第 1–4 批；第 5 批另 +32，见下文） | 30（独立审查 R-17 更正，原记 35：installation +7、config 门禁 +6、uninstall +3、upgrade-cmd +3、completion +2、env-alias +2、tui +2、archive +2、version-compare +1、httpapi-global +1、mdns +1；help 快照 34 key 全量重生成；oracle 修订 1 处：T-20 原「package.json 存在」断言随 D-8 反转） |
| 测试通过率 | 全套 4363/4363（三 shard，0 fail）；typecheck 30/30；安装器 15/15 |
| 发现 bug 数 | 评审 16 项全部核实为真 + 核对时另发现 3 项（✚a 带 `v` target 400、✚b `method()` 放大 `--install-dir` 问题、✚c 死接口）+ 实施中新发现 1 项（第 3 批 Windows CI 的 `archive.test` 平台假设） |
| 修复 bug 数 | 20/20（✚b 按决策 D-6 保持上游语义、只做文档说明） |
| 每个 bug 的 RED 验证 | 产品缺陷 13/13 有 RED；测试/文档类 7 项由 falsify 或事实核对覆盖 |
| 迭代轮次 | 修正方案 4 轮（初稿 → 不采纳项逐条讨论 → D-7/D-8/D-10 复核改判 → 决策入档）+ 实施 4 批 + 第 2 批 Windows CI 补修 1 轮 |

## 经验教训（已回写本地规则文件 `CLAUDE.md`，不入库）

- `testEffect(...).effect` 跑在 TestClock 上：`Effect.sleep`/`Effect.timeout` 永不触发，需要真定时器的用例用 `.live`。`Effect.timeout` 包 `Flock.effect` 会永久挂起（裸 runtime 也挂）——只用 Flock 的 `timeoutMs` + `Effect.exit`；Flock 超时是 Die，`mapError` 看不到。
- 改「字符串常量」时追它的**来源**：mDNS default 在 yargs `default` 里另有一份、补全脚本的命令名在 `scriptName` 里——两处都是"改了 fallback 但 fallback 永不触发"的同型缺陷。
- 门禁谓词以"被解析的实体在哪"为准，不以"声明它的文件在哪"为准（ESM 从插件文件向上找 `node_modules`）。
- 去重是 first-wins 时，提前合并一个来源的条目会翻转它的优先级——需要"看见"而不该"改变"的集合单独传。
- 随机测试的 PRNG 取高位（LCG 低位交替会让采样退化到单一类别），并加非退化 sanity 断言；随机同前缀配对概率极低的分支要由采样派生。
- lint 与 HEAD 基线**逐规则**对比（不是只看总数），两批各抓到 3 条自己新增的告警。
- 测试里给 `path.resolve` 喂 POSIX 路径在 Windows 上会被重新挂到盘符下——fixture 用宿主 `path` 构造，与产品调用同形。
- `pr-standards`/`pr-management` 这类 `pull_request_target` + `pull-requests: write` 的工作流在 fork 上集体 `startup_failure` 而其他工作流正常，先查是否仓库级（所有分支、所有作者、同一时间点起），再决定是否需要绕；不要在本 PR 里改工作流绕它。
- GitHub `gh run list --json` 不接受带空格的字段串（`--json a,b,c`）；`gh api` 没有 `-R`（用 `repos/<owner>/<repo>/...` 路径）；job 日志要用 `actions/jobs/<id>/logs` 端点，`gh run view --log` 在 fork 上对部分 run 返回空。

## 第 5 批：独立审查后的修正（2026-12-04）

第 4 批推送后、回复 reviewer 之前，按 workflow §6.5 路径 B 的原则做了独立审查（五个只读 subagent，只给评审原文/修正方案/diff，不给主 agent 自审结论；每条发现都在代码或探针上复核，审查意见中不成立的两条已剔除）。发现与决策记录在 `docs/fixes/installation-fix-pr82-review-r2.md` 的「附：独立审查发现与第 5 批修正方案」（R-1～R-18，D-A～D-M）。

| 发现 | 修正 | RED / falsify |
|---|---|---|
| R-1 T-12 记录为假（两用例从未隔离 binDir，在真实 `~/.bun/bin` 建 staging） | 加 `withBinDir()`；源码契约「每个调 `upgrade()` 的用例都隔离 execPath」；`afterAll` 泄漏检查 | 契约：去掉一处隔离 → RED |
| R-2 seam 测试为空（recording layer 提供在 body 内，`serviceUse` 代理看外层） | recorder 合进外层 layer + `seen.length > 0` + 源码契约（seam 若在模块求值期读 env，事后设 env 观察不到——第一版 falsify 没红，由此发现） | 加回 seam → RED |
| R-3 D-4 契约钉不住顺序 | 加 `if (yield* liveExists()) { yield* attempt(() => fs.rm(parked` 与 `else if (yield* parkedExists())` 的顺序/控制流断言 | `rm(parked)` 改无条件 → RED |
| R-4 门禁时序反向漏洞（`OPENCODE_CONFIG_DIR` 最后处理，声明指向更早目录的插件漏装） | `loadInstanceState` 拆两遍：先全部合并，再逐目录门禁+安装；`contentOrigins` 预读随之冗余删除 | 一遍版对「CONFIG_DIR 声明 `../<global>/x.ts`」RED |
| R-5 `uninstall` 删用户自己的 PATH 行 | 只认安装器形态（标记 + 指向 `~/.fcode/bin` 的 PATH 行，或独立行）；裸注释不认领；扫全部候选；`getShellConfigFile` 保留为首个的兼容导出 | 旧语义下「裸注释 + 用户 PATH」「扫全部候选」两例 RED；`--install-dir` 任意目录那条按 D-C 作 oracle 修订 |
| R-6 `FCODE_PURE` 两读点解析面不同 | 别名表注释；`FCODE_PURE=0/1` 两读点一致的用例；文档 H4 | — |
| R-7 `OPENCODE_CONFIG` 单文件无测试；TUI 从不装进全局配置目录 | 单文件用例（`Flag.OPENCODE_CONFIG` 是快照，测试用 `defineProperty` 设）；TUI install dirs 含 `Global.Path.config` | TUI 用例对旧过滤 RED |
| R-8 `extname` 猜文件/目录 | 相对 spec 只认 CONFIG_CONTENT/远程（cwd），其余 fail-closed | 还原 `extname` → RED |
| R-9 大小写 | win32/darwin 折叠大小写 | 纯函数用例（posix 上按设计不折叠，文档注明） |
| R-10/11/12 残留 `opencode`：`fcode pr` spawn 官方二进制、ACP terminal-auth command、`--mini` UI | `process.execPath` / `"fcode"` / 6 处字面量；`rename-residue.test.ts` 契约；ACP 既有用例加 `command` 断言 | 还原 spawn → RED |
| R-15 快照无显式 oracle、resolver 链无测试 | 快照前显式 `not.toContain("opencode.local")` + usage 行名；`network-resolver.test.ts` 四例 | 恢复 yargs default → 显式断言 RED |
| R-16 文案丢原因、用例缺口 | `reason()` 解包 `UnknownError.cause`；tar 非零退出透出 stderr；`upgrade-cmd` 加 `order>0`/显式 target；`beta.10>beta.9`；chmod 用例 root 守卫 + 文案断言 | 三条各自 falsify RED |
| L1–L8 | 锁键 win32 小写；`cli/upgrade.ts` 加 channel 守卫；`--mdns-domain ""` 视为未设；sums 重复条目视为歧义；uninstall 提示补 `rg`；残留字面量；prettier + 删未用导入；下载 body 60s 空闲超时（`Stream.timeoutOrElse`） | channel 两例 / 空串 / 歧义 / 空闲超时 各自 RED |

### 第 5 批验证与度量

- 全套回归（第 5 批终态；34 个代码/测试文件运行前冻结 hash、运行后逐一比对一致，运行期间只改 `.md`）：opencode 包三 shard **4393 pass / 0 fail / 28 skip / 1 todo**（97+97+97 = 291 文件，比第 4 批多 2 个文件）；`bun turbo typecheck --force` **30/30**；安装器 Python **15/15**。
- 事后补做的 falsify：D-D/D-E/D-F 三个纯字面量改动此前没有逐项记录 RED——把 6 个源文件回退到 HEAD、保留新测试 → 3 个套件 **5 RED**（`rename-residue` ×3、`permission.shared` ×1、ACP `command` 断言 ×1）；恢复后 hash 与冻结快照一致。
- lint（34 个触碰文件，与 HEAD 基线在同一棵树上用 stash 对比、逐规则逐文件）：**77 vs 79，零新增、少 2 条**（清掉了 `plugin.test.ts` 的空文件告警与 `installation/index.ts` 的未用导入）。注意：在 `git worktree` 里跑基线会因缺 `node_modules` 而静默丢掉全部 type-aware 规则，数字不可比——基线必须在主树上取。
- prettier：34 个代码/测试文件全部通过；6 个触碰的 `.md` 在 HEAD 就不过（仓库不强制 markdown 格式化，`docs/workflow.md` 自身也不过），未重排。

| 指标 | 数值 |
|---|---|
| 新增代码行（非文档，`3980a65b56..工作树`） | ~920（含测试；测试约占三分之二） |
| 修改/删除代码行 | ~366 |
| 涉及文件 | 43（代码+测试 34、文档 9） |
| 新增测试用例 | **32**（installation +7、plugin +8、network-resolver +4、rename-residue +3、uninstall +2、upgrade +2、upgrade-cmd +2、config +2、tui +1、version-compare +1；另 3 个既有用例断言/期望被修改，含 1 处 oracle 修订随 D-C） |
| 测试通过率 | 全套 4393/4393（0 fail）；typecheck 30/30；安装器 15/15 |
| 发现 bug 数 | 独立审查 18 组发现（R-1～R-18），复核后 2 条审查意见不成立被剔除 |
| 修复 bug 数 | 18/18（R-6 按 D-G 只做测试+文档、不改 core） |
| RED / falsify | 产品缺陷全部有 RED；3 条测试 oracle 修正（R-1/2/3）各有 falsify；字面量类改动事后补 falsify（5 RED） |
| 迭代轮次 | 独立审查 1 轮（5 个审查者）+ 修正方案补节 1 轮 + 决策 13 项逐条拍板 + 实施 1 批 + 坑 5 条 |

**两轮合计**（第 1–5 批）：新增用例 30 + 32 = **62**；全套 4393 通过；发现/修复 20 + 18 = 38 项。

### 第 5 批推送后的 CI

head `87402638ae`：10 绿 2 红。

- `unit (windows 2/3)`：**本批引入**。L1 让产品在 win32 上把锁键小写化，但锁用例预持的仍是 `path.resolve(binDir)`；runner 临时目录含大写（`C:\Users\RUNNER~1\…`），测试持 A 锁、产品拿 B 锁，升级没等。修复 `cf662bb321`：用例经 `Installation.upgradeLockKey` + 源码契约（falsify RED）。
- `unit (linux 2/3)`：`test/cli/tui/plugin-add.test.ts`（upstream 文件，本 PR 未触碰）首用例 61.7s 超时，同文件第二个用例被 `init()` 的 cwd 守卫连带。链路：用例不传 `plugin_origins` → 裸 `TuiConfig.pluginOrigins()` → 构建真实 TuiConfig layer → 向上走到 `<repo>/.opencode`（tracked `tui.json` 声明 `./plugins/tui-smoke.tsx`）→ 门禁为真 → **在单元测试里向仓库自己的 `.opencode` 真实 `npm install`**（冷 runner 无 node_modules）。dev 对每个走过的目录无条件装、同样触发；本 PR 没有新增安装目标。本分支此前 6 次 run 无此失败，本地单跑/整目录/冷缓存 shard 2 均绿 → timing flake。处置（用户裁决）：只重跑，不改 upstream 测试；`test/cli/tui/` 家族共 10 处 `init()` 不传 `plugin_origins`，整体隔离见 #119（调用点表、链路、冷/热安装实测 79.6s / 17.1s）。

### 发出（2026-12-07）

- PR 描述 PATCH 与 reviewer 回复在用户逐段审过草稿后发出（回复：`pull/82#issuecomment-7471066889`），并请求 lihaokun 复审。按用户意见，回复里不提 `pr-standards`。
- 回复「流程与验证」节如实写了两条 CI 红：Windows 锁键（本批引入，`cf662bb321` 已修）与 linux `tui/plugin-add` 超时（upstream 预存 flake，重跑即绿，隔离见 #119）。

### 合并 dev（#118，2026-12-08）

dev 合入 #118（`0007397f88`：测试 preload 与 HttpApi exerciser 环境关闭 npm audit、CI 共享 npm cache）之后，把 dev 合进本分支（`5bf8ff4e6c`，合并提交——本分支的 commit hash 已被回复与文档引用，不 rebase）。

- **文本冲突 1 处**：`test/server/httpapi-exercise/environment.ts` 相邻行——本分支把 exerciser 的 XDG 子目录改成 `fcode`，dev 在其正上方插入 `NPM_CONFIG_AUDIT=false`。两侧原样保留。
- **语义交叉（无产品行为交叉）**：#67 = 门禁为真才装 SDK（少装）；#118 = 装的时候不跑 audit。两者独立叠加。但 #118 的三处注释前提「config loader 对每个新 config dir 都装 SDK」在 #67 之后不再成立——改为「持有插件文件的 config dir（#67 门禁）」，回归测试头注释保留「#117 诊断时还没有门禁」的历史描述（`77e682d32b`，仅注释）。不改编码器会误导后来者以为触发条件已消失而删掉开关；#119 那条路径（仓库自己的 `.opencode`）仍然会装、只是不 audit。
- **验证**（合并树 `77e682d32b`）：`turbo typecheck --force` 30/30；opencode 包三 shard **4397 pass / 0 fail / 28 skip / 1 todo**（292 文件；比合并前 +1 文件 +4 用例 = #118 的 `preload.test.ts` ×3 + 本分支 `cf662bb321` 的锁键契约 ×1）；`bun run test:httpapi` 3 模式 × 209 场景 0 fail（136s）；lint 在 #118 触及的 3 个文件上 1 条告警为合并前两侧共有的预存项（`preload.ts` 的 `rm` helper），零新增；依赖无变化（lock 未动）。

### 第 5 批踩到的坑

- **falsify 不红就是 oracle 错了**：seam 测试第一版「加回 seam」仍绿——seam 在模块求值期读 env，测试在 body 里事后设 env 根本观察不到。补了源码契约才可证伪。同理 `afterAll` 的泄漏检查对「用了 staging 但清理成功」的无隔离用例不红，真正钉住 R-1 的是源码契约。
- **`Fiber.await` + `Effect.exit` 的嵌套 Exit 又咬了一次**：`Effect.timeout(Fiber.await(fiber), …).pipe(Effect.exit)` 是三层——最外层 timeout、中间 fiber 结局、最内层 `upgrade().pipe(Effect.exit)`。只剥一层会把失败当成功（stall 用例第一版报「unexpectedly succeeded」，产品其实已正确失败）。
- **TestClock 下 `Effect.sleep` 永不触发**（已知），这次换成了 `Effect.promise(() => new Promise(setTimeout))` 等真实 I/O 落地，再 `TestClock.adjust` 驱动空闲超时。
- **用切片替换改测试文件切错了区域**：一次 `s.index()` 起点选错，把 lock 用例的尾部覆盖了。从 HEAD 重新用「断言 `count == 1` 再替换」的脚本一次性重放全部编辑。
- **`Flag.OPENCODE_CONFIG` 是模块级快照**（`OPENCODE_CONFIG_DIR` 是 getter）：在测试 body 里设 env 对它无效，要 `Object.defineProperty(Flag, …)` 并在 finally 还原原描述符。

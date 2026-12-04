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
- 第 4 批推送前的全套回归（fixture 冻结，运行前后 hash 一致；运行期间只改了修正方案文档这一个 `.md`）：opencode 包三 shard **4363 pass / 0 fail / 28 skip / 1 todo**（97+96+96 = 289 文件），`bun turbo typecheck --force` **30/30**，安装器 Python **15/15**。
- 受影响套件单独复跑：installation 23、config 38、tui 4、env-alias 8、uninstall 8、completion 2、help 快照 34、mdns 4、httpapi-global 5、upgrade-cmd 3、archive 2、serve 5、error 6、run 套件 232、provider 104。
- lint：每批与 HEAD 基线逐规则对比，零新增告警。
- **CI**：第 1–3 批推送后 `test` 工作流的 6 个 unit shard 里只有 Windows 2/3、3/3 红（且都只因 `archive.test.ts` 两条用例，第 4 批已修），其余 typecheck / e2e ×2 / storybook / nix-eval 全绿。`pr-standards` 自 2026-12-03 起在本 fork 对**所有** PR（4 个分支、两位作者、含 `pr-management`）`startup_failure`，最后一次成功是 12-02 08:47Z；工作流文件在 dev 与分支上完全相同、YAML 合法、同一 action pin 在上游同一分钟正常——判为 fork 仓库级 Actions 配置/平台问题，需仓库 admin（lihaokun）在 Settings → Actions 看；本 PR 不改工作流去绕它。
- **未验证面**（如实）：真实 Windows 运行中 `fcode.exe` 的 park 回滚/自愈时序（CI fixture 不是当前进程；仅源码契约测试 + unix 边界用例）；60s 锁等待超时路径（Flock 选项不可注入，仅契约）；nix `installPhase`（nix-eval 只求值）；beta 渠道与 TUI 事件分支 E2E。

## 度量

| 指标 | 数值 |
|---|---|
| 新增代码行（非文档，`6cf6b8e440..HEAD`） | ~1470（含测试） |
| 修改/删除代码行 | ~490 |
| 涉及文件 | 59（代码+测试 51、文档 8） |
| 新增测试用例 | 35（installation +9、config 门禁 +6、uninstall +3、upgrade-cmd +3、completion +2、env-alias +2、tui +2、archive +2、version-compare +1、httpapi-global +1、mdns +1；另 help 快照 34 key 全量重生成；oracle 修订 1 处：T-20 原「package.json 存在」断言随 D-8 反转） |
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

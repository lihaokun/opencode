# 修正方案 — unit 分片 CLI 子进程测试超时（#117）

- 状态：根因已定位并本机复现；修复已实施（测试基建，不改产品代码）；**2026-12-07 评审轮按 reviewer 意见精简为核心修复**（见第九部分：移除常驻诊断、`NPM_CONFIG_CACHE` 透传、exerciser 自包含、新增回归测试）；**同日自审轮移除冗余的 job 级 `NPM_CONFIG_AUDIT`**（它让回归测试在 CI 里恒真）。首轮 CI（run 47053727761）：6 个 unit 分片零冻结；HttpApi exerciser 不走 test preload 仍吃 audit → 第二轮把 `NPM_CONFIG_AUDIT=false` 提到 job 级并修正 npm 缓存路径。第二轮 CI（run 47058836302，head 02dca460be）：**linux 三分片 + windows 3/3 全绿，exerciser 绿，六分片 trace 零冻结**；windows 残留两族与 #117 无关（windows 1/3 `shell-background` 10s——#93 同样的 3 个用例；windows 2/3 ShareNext——ModelsDev 真实网络请求，见文末 P4）
- 日期：2026-12-03
- 对应 issue：[#117](https://github.com/lihaokun/opencode/issues/117)
- workflow 路径：`docs/workflow.md` §7 bug-fix flow；修复分类：测试/CI 基建，不改变公共接口或 Agent 契约

## 第一部分：现象与复现

PR #105（run [46797855789](https://github.com/lihaokun/opencode/actions/runs/46797855789)、[46810010318](https://github.com/lihaokun/opencode/actions/runs/46810010318)）、#93（[46844352183](https://github.com/lihaokun/opencode/actions/runs/46844352183)）、#88（[47013470728](https://github.com/lihaokun/opencode/actions/runs/47013470728)）的 unit 矩阵全红，失败成员每轮轮换，全部落在 CLI 子进程测试。dev 在 2026-11-28（run [46107760776](https://github.com/lihaokun/opencode/actions/runs/46107760776)）全绿；三个 PR 在 `package.json` / `test.yml` / `bunfig.toml` 上与 dev 零 diff。

失败形状：(1) ACP `Timed out waiting for ACP initialize (30s/60s)`；(2) `acp/config-options` 只有外层 `this test timed out after 60000ms`、**没有**内层文案；(3) harness `expected exit 0, got -1 after 162809ms`（预算 60s）。

**本机复现**：需要**冷的 npm 缓存**（`HOME=<空目录> npm_config_cache=<空目录>`）才会出现。`taskset -c 0,1` + CI 参数跑完整 shard 2/3：3 次事件循环冻结（57–59s），4 个用例超时（HttpApi 族——与 CI 的"轮换成员"一致），墙钟 384s，父进程 CPU 320s。

## 第二部分：根因

1. `packages/opencode/src/config/config.ts:453-472`（`config/tui.ts:237` 的 TUI 配置 layer 有同类安装）：配置加载器对**每个**配置目录 forkDetach 一个 `Npm.install(dir, { add: "@opencode-ai/plugin" })`；目录没有 `node_modules` 就走 `Arborist.reify`（真实的 `npm install`）。
2. 测试隔离保证了"没有"是常态：`test/preload.ts` 给每个 bun test 进程一个新的 `XDG_CONFIG_HOME`；CLI harness 给每个子进程新的 `HOME`/XDG（tmpdir）。于是**每个测试进程、每个 ACP 子进程**启动时都装一次 `@opencode-ai/plugin`。
3. Arborist 默认 `audit: true`。registry 对 `@opencode-ai/plugin`（~12,000 个已发布版本）、`@opencode-ai/sdk`（~11,800）返回 advisory；`@npmcli/metavuln-calculator` 的 `Advisory.load → testVersions` 对每个版本跑 `semver.satisfies` → **60–90s 纯 CPU，在该进程主线程**。测试进程与子进程同时跑 → 两个核各 ~100%。
4. 主线程被占满 → 事件循环冻结 53–94s → 窗口内所有 timer 迟到 → 30s/60s 的 ACP 请求 deadline 与 harness 60s 子进程 deadline 落在窗口内就红，落在窗口外就绿。
5. 本机一直绿的原因：4.9GB 的热 `~/.npm/_cacache` 已含 `security-advisory:*` 条目，`Advisory.load` 判定 `unchanged` 后跳过 `testVersions`；CI runner 每次冷缓存。

**证据链**（PR #105 head 上 4 轮诊断 run，24 个 shard trace）：runner 4 vCPU/16GB；JS 循环探针 bun 58–90ms（本机 65）、冷 CLI 启动 1.5s（本机 1.1）——运行时与启动都正常；每个 shard 恰好一次 53–94s 冻结，`/proc/self/stat` 显示父进程 state=R、utime +73..+96s，整机 idle 44–73%、steal 0；冻结期写出的 CPU profile：**10/10 个父进程 stall profile 63–89% 在 `semver`/`advisory.js`**，每个 linux shard 被卡的那个 ACP 子进程 82% 在 arborist/semver（其余子进程 0–1%）。裸 Arborist 本机 A/B：audit 关 64s，audit 开 203s。

上游 `packages/core/test/preload.ts` 在 2026-09-04（#47222）已加 `NPM_CONFIG_AUDIT=false`，但只加在 core 包。

**放大器（独立缺陷，未修）**：`test/lib/cli-process.ts:231` 的 `ChildProcess.make` 没传 `forceKillAfter`，`cross-spawn-spawner.ts:429-448` 无 `forceKillAfter` 时 SIGTERM 后**无界等待 `close`**——这是 162s 才返回的结构性原因。

## 第三部分：参考实现对照

非算法修正。内部参考：上游 core 包的 `test/preload.ts`（#47222）用 `NPM_CONFIG_AUDIT=false` 解决同一问题；`docs/fixes/ci-fix-windows-runner-tests.md` 的"先测量再调预算"原则。

## 第四部分：修复方案

1. `packages/opencode/test/preload.ts`：`process.env["NPM_CONFIG_AUDIT"] = "false"`。子进程经 `{...process.env}` 继承，测试进程与 ACP 子进程的 audit 同时消失。
2. `.github/workflows/test.yml`：~~job 级 `env: NPM_CONFIG_AUDIT: "false"`~~ **[已移除，2026-12-07 自审轮]**——它当初是为 HttpApi exerciser（`bun run test:httpapi`，不经过 test preload；首轮修复后两个 attempt 各超时一个 30s scenario）加的；评审轮让 `environment.ts` 自设之后 unit job 里再没有别的步骤跑 npm install，而它会把 `test/preload.test.ts` 的前两条断言在 CI 里变成恒真（实测：删掉 preload 行 + job env 在 → 3 pass）。现在 audit 只在两个消费点各设一次（`test/preload.ts`、exerciser 的 `environment.ts`）。另加 `Cache npm`（路径由 `npm config get cache` 解析；首版写成 `runner.temp/..` 指错目录）并把 `NPM_CONFIG_CACHE` 写入 `$GITHUB_ENV`，让每个新配置目录的剩余安装 IO 从 ~55s 降到 ~10s。
3. ~~保留诊断 preload、junit reporter、runner shape、artifact 上传作为回归 tripwire~~ **[已废弃，2026-12-07 评审轮]**：reviewer 要求 PR 精简为核心修复，且常驻诊断自身有四个已复现问题（profiler 启动即开且健康分片永不 stop、`ps --ppid` 参数错排、`Profiler.stop` 无错误处理、`mkdir ../../ci-diag` 越界 + artifact 名缺 `run_attempt`）。诊断代码已整体移除；定位时它产出的证据链保留在本文第二部分。复发时的重加要点：profiler 改为观察到首个 ≥5s 空隙后再 start（不要常驻）、孙进程查询用 `ps --ppid p1,p2`（逗号分隔）、`Profiler.stop` 回调处理 `err` 并给 Promise 加 `.catch`、输出目录用 `$GITHUB_WORKSPACE` 绝对路径、artifact 名带 `-${{ github.run_attempt }}`。

不改：测试集合、任何超时预算、`--max-concurrency`、turbo 调度、产品代码。

## 第五部分：正确性论证

- **根因消除**：audit 关闭后 `reify.js:1030` 直接 `auditReport = null`，metavuln/semver 路径不可达；本机裸 Arborist audit=false 的 profile 里没有任何 audit-report/advisory 帧。
- **无回归**：`NPM_CONFIG_AUDIT` 只影响 npm 的 audit 行为，不影响安装结果；core 包已运行三个月。冷缓存下完整 shard 2/3：冻结 3 次 → 0 次，墙钟 384s → 180s，CPU 320s → 111s；最终树本机 shard 1/2/3 全绿（151s / 130s / 283s，max lag 285ms）。
- **剩余冷启动成本**：audit 关闭后安装本身仍需 ~55s（冷）/~10s（热）IO，`forkDetach` 不阻塞主线程；插件启动类测试会等它——这是真实首启成本，由 F2 的缓存覆盖。

## 第六部分：测试用例清单

| 类型         | 用例                                                                                                                                                                                                                                                                                                                                                                     | 状态                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| 回归（手工） | 冷 npm 缓存 + 完整 shard 2/3：audit 开 → 3 次冻结 57–59s、4 超时；audit 关 → 0 冻结、0 超时                                                                                                                                                                                                                                                                              | 已验证（本文 §1/§5） |
| 回归（手工） | 最终树 shard 1/2/3 本机 2 核：1242/1853/1230 用例全绿，max lag 285ms                                                                                                                                                                                                                                                                                                     | 已验证               |
| 验证         | 裸 Arborist 冷缓存 A/B：audit 关 64s / 开 203s；audit 关的 profile 无 audit 帧                                                                                                                                                                                                                                                                                           | 已验证               |
| 验证         | 冷 HOME 的 ACP 子进程：t+45–60s 出现 `node_modules`（独立复现安装时长）                                                                                                                                                                                                                                                                                                  | 已验证               |
| 验证         | 首轮 CI（run 47053727761）：6 个 unit 分片 diag trace 零冻结（max lag 0.4–4.0s，之前 53–94s），linux 148/143/372s 回到 11-28 绿基线（153/155/362）；linux 1/3 与 windows 1/3 的失败属其他族：exerciser 30s scenario（audit 仍开 → 第二轮修）、`shell-background bg-marker` 10s（#93 的 run 同样失败，Windows 预存）、compaction `<250ms` 时序断言（270ms，Windows 抖动） | 已验证               |
| 验证         | 第二轮 CI（run [47058836302](https://github.com/lihaokun/opencode/actions/runs/47058836302)，job 级 audit 关 + npm 缓存）：linux 1/2/3 + windows 3/3 + e2e 首轮即绿（linux 136/157/368s，与 11-28 基线 153/155/362s 持平），HttpApi exerciser 两个 30s scenario 都不再超时；6 个分片 trace 零冻结（max lag 0.17–3.2s）。windows 2/3 的 ShareNext 失败重跑即绿（见下）；windows 1/3 两次 attempt 各有 3 个 `shell-background` 用例 10s 超时（attempt 1 冷 npm 缓存、attempt 2 热缓存，同一文件同一用例集），属 Windows 预存族：#93 的 run 46844352183 windows 1/3 失败的是**完全相同**的 3 个用例，该文件在 linux 1/3 同 commit 只要 0.08–0.13s，且该分片 trace 零冻结（父进程健康）→ 是子进程首输出在 Windows 慢，不是 #117 | 已验证（linux 全绿；windows 残留两族见下） |

## 第七部分：代码更新清单

| 文件                                        | 改动                                           | 状态  |
| ------------------------------------------- | ---------------------------------------------- | ----- |
| `packages/opencode/test/preload.ts`         | `NPM_CONFIG_AUDIT=false` + 注释                | 本 PR |
| `.github/workflows/test.yml`                | `Locate npm cache`（含 `NPM_CONFIG_CACHE` → `$GITHUB_ENV`）+ `Cache npm`；`Run unit tests` 与 job env 回到 dev 版本 | 本 PR |
| `packages/opencode/test/ci-diag-preload.ts` | 已删除（评审轮；曾用于定位，见 §四.3）          | 本 PR |
| `packages/opencode/test/server/httpapi-exercise/environment.ts` | `NPM_CONFIG_AUDIT=false`（脚本自包含）        | 本 PR |
| `packages/opencode/test/preload.test.ts`     | 新增：env / `NpmConfig.load().audit` / exerciser 子进程 三条回归 | 本 PR |

## 第八部分：文档更新清单

| 文档                                                                          | 要改什么                                                                 | 状态  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----- |
| 本文件                                                                        | 根因/证据/修复/A-B                                                       | 本 PR |
| `docs/devlog/2026-12-03-issue117-ci-diag.md`                                  | 补根因与修复结果                                                         | 本 PR |
| issue #117                                                                    | 回复：20 路并发前提不成立 + 真实根因 + 修复 + 两个无关的 Windows 问题（A/B）   | 已发（[评论](https://github.com/lihaokun/opencode/issues/117#issuecomment-7373486354)，标题已改为正确根因） |
| PR #105 devlog `docs/devlog/2026-11-02-provider-output-token-max-fallback.md` | 其"CI unit 分片两轮全红的根因"段仍是 20 路并发说法，需标注已被 #117 修正 | PR #105（该文件属 #105 的 diff；修正意见由本 PR 提供） |

**后续候选（另开 issue）**：

- (P1) 产品侧首启 UX——新机器首次运行 CLI/TUI 在主线程付同样的 `npm install + audit`（上游同款行为）。
- (P2) harness `ChildProcess.make` 加 `forceKillAfter` 让超时回收有界。
- (P3) 配置加载器是否真的需要在每个 fresh 配置目录预装 `@opencode-ai/plugin`。
- (P4) **单元测试里的 ModelsDev 真实网络请求**（Windows 2/3 ShareNext 失败的根因，与 #117 无关）：`ModelsDev.layer` 构造时 `forkScoped(refresh())`（`packages/core/src/models-dev.ts:255-258`），`refresh()` 判 `fresh()` 看的是 `Global.Path.cache/models.json` 而不是 `OPENCODE_MODELS_PATH`——opencode test preload 只设了后者（fixture），所以**每个**构建了 `Provider.node` 的测试进程（`ShareNext.node → Provider.node → ModelsDev.node`）都会在 layer 构造时发起一次真实 `GET https://models.opencode.ai/api.json`，而且用的是**该测试的 fake HttpClient**（override 替换的是 `httpClient` node）。探针（fixture MODELS_PATH + DISABLE=false 构造 `ModelsDev.node`）实测 fake client 收到 `GET https://models.opencode.ai/api.json`。CI 上它 ~100–300ms，偶尔抢在断言前落到 `seen[]` → `expect(seen.map(...)).toEqual([...])` 多出一行（run 47058836302 windows 2/3，历史首见，重跑即绿）；本机经代理 5.4s，首个用例直接 5s 超时（10 次跑 6 次红），加 `OPENCODE_DISABLE_MODELS_FETCH=true` 10/10 绿 3.1s。core 包 preload 自 2026-06-22（`d2c866bf70`）就设了该 flag。**不能**只在 opencode preload 加 flag：`populate()` 在无缓存文件时返回 `{}`，`provider.test.ts`/`model-status.test.ts` 等靠 `OPENCODE_MODELS_PATH` fixture 经 `get()` 取数——`get()` 走 `loadFromDisk`（读 MODELS_PATH）本来就不需要网络，所以 `refresh()` 对 `fresh()` 的判据应改为看 `OPENCODE_MODELS_PATH`（或 flag 设了 MODELS_PATH 时跳过 refresh）；改产品代码前另开 fix 流程。

## 第九部分：评审轮修正（2026-12-07，PR #118 review）

状态：**已实施，待 CI 验证**（方案经用户确认 2026-12-07）。reviewer（lihaokun）要求 PR 精简为核心修复并尽快合入。逐条核实结论（都做了实测，不是照单全收）：

### 核实结果

| 评审项 | 核实 | 结论 |
|---|---|---|
| P1.1 `ci-diag-preload.ts` 常驻开销：进程启动即开 5ms Profiler，健康分片永不 `stop()` | 读码确认：L201 `profile.start()` 无条件，L206 仅 `lagMaxMs >= 10_000` 才 stop；每秒 `Bun.spawnSync("ps")` 1–2 次（r08/r09 短测开销淹没在噪声里，长跑 6–33 分钟的累积没测，但"永不 stop"是结构性问题） | 成立 |
| P1.1 `ps` 参数错排 | 实测 `ps -o ... --ppid --ppid <pid1> <pid2>` → `error: process ID list syntax error`；正确形式 `--ppid pid1,pid2` | 成立（grandchildren 静默为空） |
| P1.1 `profile.stop()` 无错误处理/无 `.catch` | 读码确认：`session.post("Profiler.stop", (_, p) => resolve(p))` 丢 `err`，`!result.profile` 时 `TypeError`，调用处 `void ... .then()` 无 `.catch()` | 成立 |
| P1.1 `mkdir -p "../../ci-diag"` 建到工作区上两层 | step cwd 是仓库根，`../../` 确实越界；junit 没报错是靠 preload 自己按 `OPENCODE_CI_DIAG_DIR` `mkdir` 兜住 | 成立 |
| P1.1 artifact 名缺 `run_attempt`/`overwrite` | 读码确认：e2e job 的 playwright artifact 带了 `-${{ github.run_attempt }}`，unit 的没带；重跑同名会 409 | 成立 |
| P1.2 `Cache npm` 对 CLI 子进程 100% 未命中 | 实测 `NpmConfig.load`：`HOME` 被改写、无 `NPM_CONFIG_CACHE` → cache=`<HOME>/.npm/_cacache`；设 `NPM_CONFIG_CACHE` → cache=该值 | 成立（`cli-process.ts:71` 给每个子进程新 `HOME`，缓存被绕过） |
| P1.3 exerciser 本地冷缓存仍吃 audit | 读码确认：`environment.ts` 不设 audit，只靠 job 级 env | 成立 |
| P1.4 缺自动化回归 | `packages/core/test/preload.test.ts` 存在（4 行），opencode 无对应文件 | 成立 |
| P2.1 标题前缀 `ci(` 不在允许集合 | `pr-standards.yml:88` 与 `AGENTS.md:17`：feat/fix/docs/chore/refactor/test（作者是 team member 所以没被打回） | 成立 |
| P2.2 `config.ts:452` 是空行 | 当前 dev：`npmSvc.install` 在 `config.ts:453-472`；`config/tui.ts:237` 有同类 `npm.install` | 成立 |
| P2.2 devlog 写"已同步回写 `CLAUDE.md`" | 仓库跟踪的是 `AGENTS.md`；`CLAUDE.md`/`docs/workflow.md` 是本地文件（`.git/info/exclude`） | 成立（改为注明"本地"） |
| P2.3 `arborist.auditReport` 无人读取 | 读码确认（`Npm.reify` 不读 auditReport）；属 P1 首启 UX 的延伸，不放本 PR | 记为后续 |

### 修正方案

1. **移除常驻诊断**：删 `packages/opencode/test/ci-diag-preload.ts`；`test.yml` 删 `DIAG`/`DIAG_FLAGS`/`--preload`/junit reporter、`Upload unit diagnostics` 步骤、`Report runner shape` 步骤；删 `.gitignore` 的 `/ci-diag`。根因已定位，按 reviewer 意见不留 tripwire；本文档保留"若复发如何重新加诊断"的说明（探针做法、ps 正确形式、artifact 名带 attempt、profiler 应 lazy start）。
2. **`NPM_CONFIG_CACHE` 透传**：`Locate npm cache` 步骤同时 `echo "NPM_CONFIG_CACHE=$dir" >> "$GITHUB_ENV"`，让测试进程与所有 CLI 子进程（`HOME` 被覆写）统一命中 `Cache npm`。Windows 路径含反斜杠，`$GITHUB_ENV` 原样透传。实测走真实产品路径（`bun run src/index.ts acp` 子进程，全新 `HOME`，记录型 registry）：带 `NPM_CONFIG_CACHE` → 子进程的 `_cacache` 写进共享目录、`~/.npm` 零文件；不带 → 写进子进程自己的 `~/.npm`、共享目录零文件。
3. **exerciser 自包含**：`packages/opencode/test/server/httpapi-exercise/environment.ts` 顶部 `process.env.NPM_CONFIG_AUDIT = "false"`。
4. **回归测试**：新增 `packages/opencode/test/preload.test.ts`（镜像 core）：(a) `expect(process.env.NPM_CONFIG_AUDIT).toBe("false")`；(b) `NpmConfig.load(dir)` 解析出 `audit === false`。exerciser 的 `environment.ts` 不能被单测 import（它在模块顶层改 `XDG_*`/`OPENCODE_DB`，bun 又把整个 shard 跑在一个进程里，会污染后续测试）→ 用子进程 `bun -e "await import('<environment.ts>'); console.log(process.env.NPM_CONFIG_AUDIT)"` 断言输出 `false`。
5. **PR 标题**改为 `fix(test): …`。
6. **文档事实**：行号改 `config.ts:453-472` 并补 `config/tui.ts:237`；devlog 的 `CLAUDE.md` 改为"本地 `CLAUDE.md`（未跟踪）"；§七代码清单同步精简后的改动。

### 正确性论证

- **根因消除不变**：核心修复（`NPM_CONFIG_AUDIT=false` 在 test preload 与 exerciser `environment.ts` 各设一次 + `Cache npm` + `NPM_CONFIG_CACHE` 透传）逐字节不动；移除的只是观测代码与冗余的 job 级 env，不在任何被测路径上。
- **缓存命中扩大**：`NPM_CONFIG_CACHE` 只是 npm 的 cache 目录配置，不改安装结果；子进程从"每次冷缓存 reify"变成"命中 runner 缓存"，与测试进程一致。
- **无回归**：删掉的 `--preload`/reporter 不影响用例集合与断言；`.gitignore` 一行只影响本地未跟踪目录。修后本机三个 shard 全量 + CI 全绿为准。

### 测试用例清单（增量）

| 类型 | 用例 | 状态 |
|---|---|---|
| 回归 | `test/preload.test.ts`：`NPM_CONFIG_AUDIT === "false"`；`NpmConfig.load().audit === false` | 已加（本 PR） |
| 回归 | 同文件：子进程 import `httpapi-exercise/environment.ts` 后输出 `AUDIT=false`（子进程 env 先 strip 该变量，避免从 preload 继承造成假绿） | 已加（本 PR） |
| falsify | 去掉 preload 的 `NPM_CONFIG_AUDIT=false` → 前两条 RED（1 pass / 2 fail）；去掉 `environment.ts` 的设置 → 第三条 RED（`AUDIT=undefined`）；还原 → 3 pass | 已验证 |
| 验证 | 本机冷缓存（新 `HOME` + `NPM_CONFIG_CACHE`）+ CI 同命令行完整 shard 1/2/3：1323+1061+1905 pass / 0 fail，212/106/192s | 已验证 |
| 验证 | `NPM_CONFIG_CACHE` 透传（无自动化守卫，CI 基建）：真实 CLI 子进程（`bun run src/index.ts acp`，全新 `HOME`，记录型 registry），带变量时 `_cacache` 落共享目录（4 文件）、不带时落子进程 `~/.npm` | 已验证（自审轮补测） |
| 验证 | 回归测试在 CI 条件下可证伪：删掉 `test/preload.ts` 的设置 → 2 fail；删掉 `environment.ts` 的设置 → 第三条 fail；还原 → 3 pass（自审轮发现 job 级 env 会把它变成恒真，故移除 job env） | 已验证 |
| 验证 | CI run [47770205271](https://github.com/lihaokun/opencode/actions/runs/47770205271)（head 6a023ac11d，仍含 job env）：unit 六分片 + e2e 全绿；移除 job env 后的 head 见 PR checks | 已验证 |
| 验证 | CI run [47781977728](https://github.com/lihaokun/opencode/actions/runs/47781977728)（head cfd315647e，**无 job 级 env**，`NPM_CONFIG_CACHE` 透传生效）：unit 六分片 + e2e + exerciser 全绿；六分片 npm 缓存全部 primary-key 命中；linux job 403/213/299s、windows 805/641/1318s（含 setup） | 已验证 |
| 验证 | 移除 job env 后 exerciser 本机冷缓存（新 `HOME`/`NPM_CONFIG_CACHE`，父进程未设 `NPM_CONFIG_AUDIT`）：`bun run test:httpapi` 三模式 × 209 scenario，0 fail / 0 timeout，154s | 已验证（自审轮） |

### 代码更新清单（增量）

| 文件 | 改动 | 状态 |
|---|---|---|
| `packages/opencode/test/ci-diag-preload.ts` | 删除 | 已改（本 PR） |
| `.github/workflows/test.yml` | 删诊断步骤/flags（`Run unit tests` 回到 dev 版本）；`NPM_CONFIG_CACHE` 写入 `$GITHUB_ENV`；自审轮移除 job 级 `NPM_CONFIG_AUDIT` | 已改（本 PR） |
| `.gitignore` | 删 `/ci-diag`（文件回到 dev 版本） | 已改（本 PR） |
| `packages/opencode/test/server/httpapi-exercise/environment.ts` | `NPM_CONFIG_AUDIT=false` | 已改（本 PR） |
| `packages/opencode/test/preload.test.ts` | 新增回归 | 已加（本 PR） |
| 本文档 / devlog | 行号、`CLAUDE.md` 注明、清单同步 | 已改（本 PR） |

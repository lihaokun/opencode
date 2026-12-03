# 修正方案 — unit 分片 CLI 子进程测试超时（#117）

- 状态：根因已定位并本机复现；修复已实施（测试基建，不改产品代码）。首轮 CI（run 47053727761）：6 个 unit 分片零冻结；HttpApi exerciser 不走 test preload 仍吃 audit → 第二轮把 `NPM_CONFIG_AUDIT=false` 提到 job 级并修正 npm 缓存路径。第二轮 CI（run 47058836302，head 02dca460be）：**linux 三分片 + windows 3/3 全绿，exerciser 绿，六分片 trace 零冻结**；windows 残留两族与 #117 无关（windows 1/3 `shell-background` 10s——#93 同样的 3 个用例；windows 2/3 ShareNext——ModelsDev 真实网络请求，见文末 P4）
- 日期：2026-12-03
- 对应 issue：[#117](https://github.com/lihaokun/opencode/issues/117)
- workflow 路径：`docs/workflow.md` §7 bug-fix flow；修复分类：测试/CI 基建，不改变公共接口或 Agent 契约

## 第一部分：现象与复现

PR #105（run [46797855789](https://github.com/lihaokun/opencode/actions/runs/46797855789)、[46810010318](https://github.com/lihaokun/opencode/actions/runs/46810010318)）、#93（[46844352183](https://github.com/lihaokun/opencode/actions/runs/46844352183)）、#88（[47013470728](https://github.com/lihaokun/opencode/actions/runs/47013470728)）的 unit 矩阵全红，失败成员每轮轮换，全部落在 CLI 子进程测试。dev 在 2026-11-28（run [46107760776](https://github.com/lihaokun/opencode/actions/runs/46107760776)）全绿；三个 PR 在 `package.json` / `test.yml` / `bunfig.toml` 上与 dev 零 diff。

失败形状：(1) ACP `Timed out waiting for ACP initialize (30s/60s)`；(2) `acp/config-options` 只有外层 `this test timed out after 60000ms`、**没有**内层文案；(3) harness `expected exit 0, got -1 after 162809ms`（预算 60s）。

**本机复现**：需要**冷的 npm 缓存**（`HOME=<空目录> npm_config_cache=<空目录>`）才会出现。`taskset -c 0,1` + CI 参数跑完整 shard 2/3：3 次事件循环冻结（57–59s），4 个用例超时（HttpApi 族——与 CI 的"轮换成员"一致），墙钟 384s，父进程 CPU 320s。

## 第二部分：根因

1. `packages/opencode/src/config/config.ts:452`：配置加载器对**每个**配置目录 forkDetach 一个 `Npm.install(dir, { add: "@opencode-ai/plugin" })`；目录没有 `node_modules` 就走 `Arborist.reify`（真实的 `npm install`）。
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
2. `.github/workflows/test.yml`：job 级 `env: NPM_CONFIG_AUDIT: "false"`——首轮修复后 unit 六分片零冻结，但 HttpApi exerciser（`bun run test:httpapi`，不经过 test preload）在两次 attempt 各有一个不同的 30s scenario 超时（`vcs.diff.raw`、`command.list`），同一根因；再加 `Cache npm`（路径由 `npm config get cache` 解析；首版写成 `runner.temp/..` 指错目录），让每个新配置目录的剩余安装 IO 从 ~55s 降到 ~10s。
3. 保留诊断 preload（lag + `/proc` + 冻结期 CPU profile）、junit reporter、runner shape、artifact 上传作为回归 tripwire；删除两个一次性探针步骤；撤销 ACP 子进程的 `--cpu-prof` 钩子。lag 改用 `performance.now()`（Hyper-V runner 上见过 `Date.now()` 单样本跳 40 分钟）。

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
| `.github/workflows/test.yml`                | `Cache npm` 步骤；删探针步骤                   | 本 PR |
| `packages/opencode/test/ci-diag-preload.ts` | 保留；lag 用单调时钟；注释更新                 | 本 PR |
| `packages/opencode/test/lib/cli-process.ts` | 撤销 `--cpu-prof` 钩子（文件回到 dev 版本，零 diff） | 本 PR |
| `.gitignore`                                | `/ci-diag`                                     | 本 PR |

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

# 修正方案 — unit 分片 CLI 子进程测试超时（#117）

- 状态：根因已定位并本机复现；修复已实施（测试基建，不改产品代码），待 CI 验证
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
2. `.github/workflows/test.yml`：新增 `Cache npm`（`~/.npm`，键 `npm-<os>-<hash(bun.lock)>`），让每个新配置目录的剩余安装 IO 从 ~55s 降到 ~10s（插件启动类测试 30s 预算内）。
3. 保留诊断 preload（lag + `/proc` + 冻结期 CPU profile）、junit reporter、runner shape、artifact 上传作为回归 tripwire；删除两个一次性探针步骤；撤销 ACP 子进程的 `--cpu-prof` 钩子。lag 改用 `performance.now()`（Hyper-V runner 上见过 `Date.now()` 单样本跳 40 分钟）。

不改：测试集合、任何超时预算、`--max-concurrency`、turbo 调度、产品代码。

## 第五部分：正确性论证

- **根因消除**：audit 关闭后 `reify.js:1030` 直接 `auditReport = null`，metavuln/semver 路径不可达；本机裸 Arborist audit=false 的 profile 里没有任何 audit-report/advisory 帧。
- **无回归**：`NPM_CONFIG_AUDIT` 只影响 npm 的 audit 行为，不影响安装结果；core 包已运行三个月。冷缓存下完整 shard 2/3：冻结 3 次 → 0 次，墙钟 384s → 180s，CPU 320s → 111s；最终树本机 shard 1/2/3 全绿（151s / 130s / 283s，max lag 285ms）。
- **剩余冷启动成本**：audit 关闭后安装本身仍需 ~55s（冷）/~10s（热）IO，`forkDetach` 不阻塞主线程；插件启动类测试会等它——这是真实首启成本，由 F2 的缓存覆盖。

## 第六部分：测试用例清单

| 类型         | 用例                                                                                        | 状态                 |
| ------------ | ------------------------------------------------------------------------------------------- | -------------------- |
| 回归（手工） | 冷 npm 缓存 + 完整 shard 2/3：audit 开 → 3 次冻结 57–59s、4 超时；audit 关 → 0 冻结、0 超时 | 已验证（本文 §1/§5） |
| 回归（手工） | 最终树 shard 1/2/3 本机 2 核：1242/1853/1230 用例全绿，max lag 285ms                        | 已验证               |
| 验证         | 裸 Arborist 冷缓存 A/B：audit 关 64s / 开 203s；audit 关的 profile 无 audit 帧              | 已验证               |
| 验证         | 冷 HOME 的 ACP 子进程：t+45–60s 出现 `node_modules`（独立复现安装时长）                     | 已验证               |
| 待定         | CI 全绿（修复后 run）                                                                       | 待 push              |

## 第七部分：代码更新清单

| 文件                                        | 改动                                           | 状态  |
| ------------------------------------------- | ---------------------------------------------- | ----- |
| `packages/opencode/test/preload.ts`         | `NPM_CONFIG_AUDIT=false` + 注释                | 本 PR |
| `.github/workflows/test.yml`                | `Cache npm` 步骤；删探针步骤                   | 本 PR |
| `packages/opencode/test/ci-diag-preload.ts` | 保留；lag 用单调时钟；注释更新                 | 本 PR |
| `packages/opencode/test/lib/cli-process.ts` | 撤销 `--cpu-prof` 钩子（回到 bb65b9e221 版本） | 本 PR |
| `.gitignore`                                | `/ci-diag`                                     | 本 PR |

## 第八部分：文档更新清单

| 文档                                                                          | 要改什么                                                                 | 状态  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----- |
| 本文件                                                                        | 根因/证据/修复/A-B                                                       | 本 PR |
| `docs/devlog/2026-12-03-issue117-ci-diag.md`                                  | 补根因与修复结果                                                         | 本 PR |
| issue #117                                                                    | 回复：20 路并发前提不成立 + 真实根因 + 修复                              | 待发  |
| PR #105 devlog `docs/devlog/2026-11-02-provider-output-token-max-fallback.md` | 其"CI unit 分片两轮全红的根因"段仍是 20 路并发说法，需标注已被 #117 修正 | 本 PR |

**后续候选（另开 issue）**：(P1) 产品侧首启 UX——新机器首次运行 CLI/TUI 在主线程付同样的 `npm install + audit`（上游同款行为）；(P2) harness `ChildProcess.make` 加 `forceKillAfter` 让超时回收有界；(P3) 配置加载器是否真的需要在每个 fresh 配置目录预装 `@opencode-ai/plugin`。

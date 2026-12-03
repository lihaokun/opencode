# 修正方案 — Linux/Windows unit 分片 CLI 子进程测试超时（#117）

- 状态：诊断阶段。本 PR 不修产品代码、不改任何测试预算，只补 CI 可观测性
- 日期：2026-12-03
- 对应 issue：[#117](https://github.com/lihaokun/opencode/issues/117)
- workflow 路径：`docs/workflow.md` §7 bug-fix flow；修复分类：测试/CI 基建，不改变公共接口或 Agent 契约

## 第一部分：现象与复现

PR #105（run [46797855789](https://github.com/lihaokun/opencode/actions/runs/46797855789)、[46810010318](https://github.com/lihaokun/opencode/actions/runs/46810010318)）、#93（[46844352183](https://github.com/lihaokun/opencode/actions/runs/46844352183)）、#88（[47013470728](https://github.com/lihaokun/opencode/actions/runs/47013470728)）三个 PR 的 unit 矩阵里，**12 个 linux 分片 + 6 个 windows 分片全部红**，失败成员每轮轮换，全部落在 CLI 子进程测试（`test/cli/acp/*`、`test/cli/run/run-process.test.ts`、`test/agent-management/workdir.test.ts`）。dev 在 2026-11-28 的同 workflow（run [46107760776](https://github.com/lihaokun/opencode/actions/runs/46107760776)）全绿；三个 PR 在 `package.json` / `test.yml` / `bunfig.toml` 上与 dev 的 diff 为零。

失败形状（从 CI 日志直接读出，三种）：

1. `acp/initialize-auth`、`acp/config-options`、`acp/prompt-content`、`acp/lifecycle`：`Timed out waiting for ACP initialize response (id 1) after 30s`（linux）/ `60s`（windows）。
2. `acp/config-options > model option is listed`（#105 linux 1/3）：`^ this test timed out after 60000ms`，**没有**内层 `Timed out waiting for ACP initialize` 文案。
3. `run-process > exhausts child missing-finish retries`（#105 linux 3/3）：`[opencode] expected exit 0, got -1 after 162809ms`，harness 预算是 60 s。

**本机复现：失败。** 用 2 核约束（`taskset -c 0,1`）+ CI 的真实参数跑 `run-process.test.ts` 29/29（75 s），完整 shard 1/3 与 3/3 分别 236 s / 292 s 全绿；ACP 三文件外加 6 个 CPU burner 抢同两个核仍 7/7（33 s）。

## 第二部分：根因分析（已排除项 + 当前边界）

**排除 #117 给出的机制**："bun 默认 `--max-concurrency=20`，22 个子进程并发 5.7 GB" —— 这是本机裸跑 `bun test <file>`（不经过 package.json script）的条件。CI 实际命令行（从日志抠出）是

```
$ bun test --timeout 30000 --only-failures --max-concurrency 4 "--shard=2/3"
```

`--max-concurrency 4` 自 2026-08-20（`99087fe7de`）起就在 `packages/opencode/package.json` 的 test script 里，探针实测 `test.concurrent` 峰值 = 4。ACP 文件用的是 `cliIt.live`（串行，一次 1 个子进程），Windows 更是 turbo `--concurrency=1` 下同样在 60 s 死。所以 issue 建议的"Linux 加 `--max-concurrency`"是 no-op，"30_000 对齐 60_000"针对的用例在三次红 run 里都没失败。

**同样排除**：bun 版本（CI 与本机同为 1.4.4，`baseline` zip 与默认 zip 是同一二进制）；冷 transpile cache（每个 child +0.15 s）；home 落盘 vs tmpfs（无差别）；子进程对 SIGTERM 的响应（本机实测 mid-stream 的 `opencode run` 53 ms 内 `exit`+`close`）；runner 镜像（11-28 绿 run 与 12-02 红 run 同为 ubuntu-26.04 `20261122.9.1`）。

**剩下的事实**：

- 红 run 的整个 shard 比 11-28 绿 run 慢 1.5–2.5×（shard 3：362 s → 452/561/599 s），不只是失败的那几个用例慢。
- 失败形状 2 意味着测试进程自己的 Effect timer（30 s）没能在 bun 的 60 s 外层 deadline 之前触发 —— **测试进程在停摆**，不是某个 child 启动慢。
- 失败形状 3 的 162 s 说明 harness 的超时回收路径本身可以拖 ~100 s（见下）。
- 红 run 的 linux 1/3、2/3 日志里有 `killed 1 dangling process`（bun 在 run 结束时发现并杀掉泄漏的子进程）；绿 run 与本机复跑都没有。

**已确认的 harness 结构性缺陷（放大器，不是触发源）**：`test/lib/cli-process.ts:231` 的 `ChildProcess.make(...)` 没传 `forceKillAfter`；`packages/core/src/cross-spawn-spawner.ts:429-448` 在没有 `forceKillAfter` 时，finalizer 是 SIGTERM 进程组 → **无界等待 `close`**，而 `close` 要等所有继承 stdio 管道的孙进程退出。这解释了"60 s 预算 162 s 才返回"能发生，但不解释串行 ACP 用例的停摆。

**结论：根因未定位。** 需要 CI 侧的真实数据（runner 核数/负载/内存、每个测试的耗时、停摆时刻谁在跑）才能在"加预算"与"修 harness"之间选对。

## 第三部分：参考实现对照

非算法修正。内部参考为 2026-08-19 `docs/fixes/ci-fix-windows-runner-tests.md`：那次同样是"本机绿、CI 随机超时"，最终靠**调度限流 + 按测量结果调预算**分五轮收敛；本 issue 的差别在于并发已经限到 4、预算已经调过两轮（#97、#106/#107），仍红，所以先要测量数据。

## 第四部分：方案（本 PR）

1. `packages/opencode/test/ci-diag-preload.ts`（新增）：仅当 `OPENCODE_CI_DIAG_DIR` 设置时生效的 preload，每秒写一行 JSON：事件循环 lag（`setInterval` 漂移）、测试进程的直接子进程与孙进程（pid/ppid/pcpu/rss/comm）、整机 cpu%/rss、`/proc/meminfo` 可用内存、load average；启动时写一行 runner 形状（cpus/型号/内存/bun 版本/argv）。不用 `bun:test` 钩子：1.4.4 里带参数的钩子会被当成 done-callback 风格而超时，`this`/ctx 也不暴露正在跑的测试。
2. `.github/workflows/test.yml`：unit job 加 `Report runner shape` 步骤（`nproc`/`free -m`/CPU 型号；Windows 打印 `NUMBER_OF_PROCESSORS`）；`bun turbo test --filter=opencode` 追加 `--preload` + `--reporter=junit --reporter-outfile=...`；新增 `Upload unit diagnostics`（`if: always()`，14 天保留）上传 `ci-diag/`。
3. `.gitignore` 加 `/ci-diag`。

不改：测试集合、任何超时预算、`--max-concurrency`、turbo 调度、产品代码。junit reporter 与 console reporter 共存（本机验证 `(fail)` 行照常打印），`--only-failures` 行为不变。

## 第五部分：正确性论证

- **不改语义**：preload 只读（`ps`/`/proc`）+ 追加写文件；不触碰 `bun:test` 的导出（模块命名空间不可 patch，已验证），不注册钩子。未设 env var 时是空模块。
- **不影响通过/失败判定**：junit 是附加 reporter；本机用 CI 的完整 turbo 命令跑 shard 1/3，1241 用例 0 fail，junit 与 `diag-*.jsonl` 均产出。
- **开销**：每秒 2 次 `ps` spawn（~10 ms），相对 60 s 预算是噪音；采样器 `unref`，不阻止进程退出。
- **局限**：Windows 没有 `ps`/`/proc`，census 为空数组，但 lag、load（恒 0）、junit 仍有效。

## 第六部分：测试用例清单

| 类型 | 用例                                                              | 状态                                                                                                                                                                                                                         |
| ---- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 验证 | 本机以 CI 的完整 turbo 命令跑 shard 1/3（含 `--preload` + junit） | 1241 pass / 0 fail / 269 s；`junit-localtest.xml` 含每个 testcase 的 `file`/`name`/`time`；`diag-*.jsonl` 237 行，观测到 4–5 个并发 bun 子进程、max lag 645 ms                                                               |
| 验证 | 孙进程 census：测试内 `sh -c 'sleep 4'`                           | 子列表 `sh`、孙列表 `sleep`，4 秒后消失                                                                                                                                                                                      |
| 验证 | 钩子方案不可行（避免回头再试）                                    | `beforeEach(function (ctx) {...})` → `a beforeEach/afterEach hook timed out before its done callback`；`this` 为 undefined；`Object.defineProperty(bun:test namespace)` → `Cannot replace module namespace object's binding` |
| 验证 | `tsgo --noEmit` 覆盖新文件                                        | 故意加类型错误后报 `ci-diag-preload.ts(154,7): error TS2322`，还原后 rc=0                                                                                                                                                    |
| 验证 | `oxlint` / `prettier --check`                                     | 0 warnings / 通过                                                                                                                                                                                                            |
| 待定 | 红 run 复现后的归因（停滞时刻的 lag 与进程表）                    | 依赖 CI artifact                                                                                                                                                                                                             |

## 第七部分：代码更新清单

| 文件                                        | 改动                                                      | 状态  |
| ------------------------------------------- | --------------------------------------------------------- | ----- |
| `packages/opencode/test/ci-diag-preload.ts` | 新增诊断 preload                                          | 本 PR |
| `.github/workflows/test.yml`                | runner shape 步骤；`--preload`/junit flags；artifact 上传 | 本 PR |
| `.gitignore`                                | `/ci-diag`                                                | 本 PR |

## 第八部分：文档更新清单

| 文档       | 要改什么                                     | 状态           |
| ---------- | -------------------------------------------- | -------------- |
| 本文件     | 诊断结果与后续决策（预算 vs harness）回填    | 待 CI artifact |
| issue #117 | 回复纠正"默认 20 路并发"的前提，附 CI 命令行 | 待发           |

后续候选（按 §4.3.1 的"被砍项记录恢复条件"）：(a) harness `ChildProcess.make` 加 `forceKillAfter`，让超时回收有界 —— 无论诊断结果如何都值得做；(b) 定位 `dangling process` 的泄漏源；(c) 若数据显示是 runner 整机慢，再按测量结果调预算或拆 CLI 子进程文件到独立 job。

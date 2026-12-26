# 开发日志 — 未配置输出额度时移除静默 32k 客户端上限（issue #98）

- 日期：2026-11-02（实施收尾 2026-11-04）
- 分支：`fix/provider-output-token-max-fallback`
- 修正方案：`docs/fixes/provider-fix-output-token-max-fallback.md`（§7.1 八部分）
- 对应 issue：[lihaokun/opencode#98](https://github.com/lihaokun/opencode/issues/98)

## 做了什么

自定义 provider 只填模型名（无 `limit`/`reasoning` 元数据）时，`maxOutputTokens`
把"未知额度"编码成 32,000 写进 wire 请求；已声明额度但 `reasoning: false` 的
模型也被 32k 夹逼。修复把"未知"还原为 `undefined`（不发送参数，服务端默认
生效），不引入任何替代常数：

- **M4（RED 先行）**：全部用例先写并在旧代码上验证 RED——helper 矩阵 2 RED
  （131072 非 reasoning 收 32000、output=0 收 32000）、normalize-skip RED、
  usable-unknown RED、wire 2 RED（max_tokens 32000 / 键存在）、native 协议
  RED（`max_tokens: 0` 实际发出）。
- **M1 核心契约**：`maxOutputTokens` → `number | undefined`（override 保持
  escape hatch：override+未知 ⇒ override）；`normalizeReasoningBudget`
  envelope undefined 整体 skip；`transportMaxOutputTokens` 先于 budget 相减
  early-return（杜绝 NaN）；删除 `session/llm.ts` 的 `OUTPUT_TOKEN_MAX`
  re-export（无 consumer）。
- **M2 请求贯通**：`overflow.usable` 两分支分别解耦——reserve 已知
  `min(20k, limit.output)` / 未知 20k；无 input 分支已知 `context -
  limit.output` / 未知 `context - 20k`（usable 升高 12k，预检推迟）。新增诊断
  纯函数 `outputTokenMaxSource` + request prep 后 `logInfo("llm output limit")`
  （初版三桶；评审轮 1 改为 hook 后记录 + 第四桶 `plugin-override`，评审轮 2
  重写 `usable()`，见下文评审轮小节）。
- **M3 native Anthropic 守卫**：`anthropic-messages.ts` 协议层
  `resolvedMaxTokens = generation?.maxTokens ?? (outputLimit > 0 ? outputLimit
  : 4096)`，未知模型回落适配器默认时 `logWarning` 显式声明来源。

## 关键决策

1. **override+未知 ⇒ override（非 undefined）**：显式环境变量是用户声明
   "我知道上限在哪"的逃生通道，切断它会让未知模型彻底失去客户端可控上限。
   helper L6221 与 wire 第三例双锚定。
2. **诊断三桶而非四桶**：目录与 config 合并在 `provider.ts` 同一字段，请求
   时不可区分；区分两者不影响"不把未知伪装成已知"的验收义务（决策已按
   deviation 记录在 issue 评论）。
3. **native 守卫放 llm 包协议级测试**（`anthropic-output-limit.test.ts`），
   而非修正方案原计划的 `llm-native.test.ts`：后者只测 opencode 侧 request
   映射，不触协议序列化，0 值守卫的 wire 断言必须落在 `LLMClient.prepare`
   的实际 body 上。第六部分已回填该偏差及理由。
4. **overflow 未知分支用 20k 而非 0/32k**：预检是本地启发式，有界本地常数
   合法（与 wire 注入的本质区别：它不声称来自模型能力）。从 `context-32k`
   到 `context-20k` 让预检推迟 12k——两个常数在模型能力未知时都无依据，取
   `COMPACTION_BUFFER` 只为与 `limit.input` 分支共用同一常数；真实溢出仍由
   provider context-overflow 错误兜底（评审轮修正了初稿"收紧"的方向描述）。

## 踩过的坑

1. **wire override 测试超时（batch 下 5000ms timeout、单独跑时过时不过）**：
   根因是 `drainWith` 每次构建隔离 LLM runtime，共享机 load average ~12 时
   构建可能超过 bun 默认 5s 测试超时。给该用例显式 30s 超时后 batch 稳定
   5/5 通过。教训：隔离 runtime 构建 + 共享机负载的组合要给显式超时，
   不能依赖默认值；"单独跑通过 batch 挂"先查负载与超时预算再查逻辑。
2. **`?? 4096` 不跳 0**：修正方案自审时发现初稿误以为 `??` 能兜住 0——
   0 不是 nullish。RED 测试实际发出 `max_tokens: 0` 才坐实守卫必要性。
3. **typecheck 暴露 `reasoningBudgetError` 入参类型**：`normalizeReasoningBudget`
   放宽为 `number | undefined` 后，内部 `fail()` 传给 error 构造器的类型
   未同步，tsgo 抓出。同步放宽即可（undefined 分支在 fail 定义前已 return）。
4. **`turbo typecheck --force` 的正确姿势**：根目录 `bun run typecheck --force`
   会把 `--force` 透传给子包 `tsgo --noEmit --force` 报 TS5093；实际
   turbo 自己吃 `--force`（cache bypass）。SIGSEGV 一次后重跑即过。
5. **cf-ai-gateway e2e 4 例失败为存量问题**：mock 库 `ai-gateway-provider`
   3.2.0 不认识 `anthropic.messages` 协议标识。stash 后在干净 HEAD 复跑
   同样失败，确认与本修复无关，不在本分支处理。

## 经验教训（已回写 CLAUDE.md）

- `maxOutputTokens` undefined 语义、32k 仅存 variant catalog、native Anthropic
  0 值守卫、协议级 vs request 映射测试不可互替——已追加到「已知限制与注意
  事项」。
- 修正方案自审抓出两处初稿错误（`??` 不跳 0、overflow 两分支不可统一），
  RED 测试在旧代码上的实际观测（`max_tokens: 0`）是修正方案正确性的最终
  裁判。

## 评审轮（PR #105，reviewer lihaokun，2026-11-26）

三条意见全部核实成立，均已修：

1. **诊断日志位置**：原打在 `chat.params` hook 之前，codex/cerebras/copilot 清掉
   `maxOutputTokens` 后日志仍报 core 值。移到 hook 之后，加 `core` 字段，
   `outputTokenMaxSource` 升为四桶（`plugin-override` = hook 返回值 ≠ 入参）。
   实现时踩了 JS 默认参数坑：`effective` 参数给默认值会让显式 `undefined`
   （"插件清掉了"）回落成 transport，被自己新加的用例抓住——四入参改为全部
   显式传。
2. **native Anthropic 未知额度 + thinking budget**：裸 4096 回落遇
   `budget_tokens ≥ 4096` 必 400（Anthropic 要求 `max_tokens > budget_tokens`）。
   按 reviewer 建议回落值改为 `max(4096, budget + 4096)`，与 AI-SDK 未知模型
   的 `4096 + budget` 同一总数。顺带发现既有偏差：native 已知额度路径的
   `transportMaxOutputTokens` 减掉 budget 后协议层不加回（AI SDK 会加），
   wire `max_tokens = limit − budget`，比 AI-SDK 路径少一个 budget——按用户
   裁决本 PR 不扩面，记入修正方案 §4.3。
3. **措辞与清理**：`context−32k → context−20k` 是 usable 升高、压缩预检
   **推迟** 12k，初稿写成"收紧"方向反了（测试断言 380_000 本身正确）；
   去掉两处 RED 阶段遗留的 `undefined as unknown as number`；normalize 工厂
   `as any` 收紧为 `as unknown as Provider.Model`；star import 改命名导入。

合并 dev（8 commits，无冲突）后在新基线上复跑。

**[已修正，2026-12-03：下段"20 路并发"的归因不成立——CI 经 package.json script 一直是 `--max-concurrency 4`；真实根因是 npm audit 在配置加载器的 forkDetach `npm install @opencode-ai/plugin` 里占满主线程 53–94s，见 `docs/fixes/ci-fix-unit-subprocess-timeouts-diag.md` 与 issue #117]**

**CI unit 分片两轮全红的根因（2026-12-02）**：首轮判为"runner 慢"是错的，用户要求重查后
在本地 2 CPU 约束（`taskset -c 0,1`）下复现了同一失败类，并做了 A/B：

- dev tip（`dc663bcf9a`，**不含本 PR 任何改动**）在同样 2 CPU 约束下跑 `--shard=3/3`：
  1217 pass / 1 fail，失败的是同一个 `run-process` 用例，墙钟与本分支一致（~5 min）
  → 失败是 dev 当前树 × 受限 CPU 的性质，与本 PR 无关。
- 机制：`cliIt.concurrent` 在 Linux 上用 `test.concurrent`（bun 默认 `--max-concurrency=20`），
  实测 `run-process.test.ts` 运行期间**同时存活 ~22 个 `bun src/index.ts run` 子进程**，每个
  RSS ~285 MB（合计 5.7 GB），挤在 2 核上；单进程裸启动 1.2 s，20 路超订后 30 s 预算
  （`unknown stream finish` 用例）先死，更慢的 CI runner 上 60 s 预算
  （`missing terminal finish` 三例，含 2/4/8 s 重试退避）也死。harness 超时后合成
  `{exitCode:-1, stdout:""}`，所以表现为"stdout 为空 + exit≠0"而非 timeout 报错。
- 对照：同一文件、同样 2 CPU，`--max-concurrency=4` → 29/29 通过（75 s）。裸启动耗时与
  单进程 RSS 在 #60 前后无变化（1.2 s / 216 MB），代码没有变慢——变的是 11-28 → 12-02
  之间 GitHub runner 的负载/配额。fork 已有同款记录（`docs/fixes/ci-fix-cli-smoke-timeouts.md`，
  Windows 侧"长耗时尚未本机复现"），本次是 Linux 侧首次本地复现。
- 处置：本 PR 不改 harness（范围控制）；CI 修复方向是给 Linux unit 分片也加
  `--max-concurrency`（或 `cliIt` 用有界并发），另开 PR。

## 评审轮 2（2026-12-15，CHANGES_REQUESTED：4 P1 + 3 P2）

四条 P1 全部核实成立，都是第一轮引入的回归，共同根因：**移除 32k 改变了
`maxOutputTokens` 的返回值域，而第一轮的"不变量保持"论证只核对了 wire 形状与
既有用例逐值不变，没有枚举 consumer 在新值域下的不变量**。

1. **`usable()` 归零（最严重）**：目录里 297 个非推理模型是 `output ≥ context`
   （"无单独输出上限"的目录约定），旧 32k 夹逼让 `context − 32k > 0`；移除后
   `usable = 0` → `willOverflow: size ≥ 0` 恒真 → 首轮 `stopForInput()`。合并树
   全量复算：`usable = 0` 共 906 个（297 本 PR 回归 + 609 dev 上就归零的推理
   模型），另 50 个 `ctx ≤ 20k` 小上下文模型在 20k 缓冲下同样归零（预存）。
   第一轮 fixture 全是 `output < context`，没覆盖。修法按 reviewer：无 input 分支
   envelope 未知或 `≥ context` 时回落 `context − min(reserve, floor(ctx/2))`，
   显式 `compaction.reserved` 原样；修后目录 `usable = 0` 为 0 个。
2. **input 分支丢 override**：第一轮把 reserve 改为直读 `limit.output`，
   `input=15k/output=32k/override=4k` 从 10,904 跌到 0。修法：reserve 经
   `maxOutputTokens`（含 override），恢复 dev 语义。
3. **`normalizeReasoningBudget` 早返回吞掉基础校验**：`512/0/-1/NaN` 透传。
   修法：有限正整数校验前置（任何 envelope）；envelope 未知时另执行 provider
   minimum 检查。**自己踩的坑**：第一版重排把 minimum 检查提到最前，但
   `variant = max` 分支会**替换** budget，替换前不应因原值 below-minimum 失败——
   604 全绿是因为没有用例覆盖该组合，靠重读控制流发现；改为已知 envelope 路径
   保持原顺序，只在未知路径早返回前检查。
4. **native Anthropic `limits` 缺失仍发 `4096 ≤ budget`**：`?? 4096` 把缺失折成
   已知，绕过 budget 加回；`generation.maxTokens = 0` 原样写出。修法：
   `knownOutputLimit` 分离配置值与兜底值，`resolved = requested ?? known ?? max(4096, B+4096)`。
   第一轮测试 `anthropicRoute(undefined)` 恰未带 budget，假绿。

P2：`outputTokenMaxSource` 测试工厂 cast 收紧；skip 用例先 `structuredClone` 再
`toEqual`；日志注释标明记录的是传输输入层参数；`CLAUDE.md` 是本地 exclude
文件（仓库只跟踪 `AGENTS.md`），契约改写进 AGENTS.md 新节「Provider Output Limits」；
devlog 三桶描述同步；协议注释对齐 §4.3。

验证：全部新用例 RED 先行（`usable` 5 组分别得 0/0/128001/0/0；prompt 双轮
`turn 1 never completed`；normalize 两条 did not throw；协议 4096/0），每条修复
后转绿并对关键项 falsify（双轮用例：改回 `max(0, context − envelope)` 立刻 RED；
minimum 用例：去掉早返回前检查立刻 RED）。

另一次操作事故：falsify 后用 `git checkout -- <file>` 还原，把同文件里未提交的
其他改动一并抹掉，靠上一步打印的 diff 重做。falsification 应在独立副本/worktree
做，或先 commit 再 falsify。

## 度量

| 指标           | 数值                   |
| -------------- | ---------------------- |
| 新增代码行数   | 369（含文档与测试）    |
| 修改代码行数   | ~45（净变更中非新增部分） |
| 删除代码行数   | 51                     |
| 涉及文件数     | 11（源码 6 + 测试 4 + 文档 3，CLAUDE.md 与 devlog 另计） |
| 新增测试用例数 | 28（helper 11 + wire 3 + 协议 8 + compaction 5 + prompt 1） |
| 测试通过率     | opencode provider 752/756（4 失败为存量 gateway mock 问题）、session 731/738+1todo、llm 包 303/303（+30 skip） |
| 发现 bug 数    | 10（初稿方案 2、类型遗漏 1、评审轮 1：3、评审轮 2：4 处回归） |
| 修复 bug 数    | 10                     |
| 迭代轮次       | 设计 5 轮/实现 1 轮/修复 1 轮/评审修复 2 轮 |

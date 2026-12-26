# 修正方案 — 未配置输出额度时移除静默 32k 客户端上限

- 状态：已实施（第六/七/八部分已回填实际状态）
- 初稿日期：2026-11-02
- 对应问题：[#98](https://github.com/lihaokun/opencode/issues/98)（自定义 provider 无元数据时静默施加 32k 上限）
- 前序修复：`docs/fixes/subagent-fix-output-length.md`（Issue #1/#2：reasoning 模型使用声明额度 + length 终态如实上报）
- 影响模块：`packages/opencode` provider transform、LLM request prep、session overflow；`packages/llm` anthropic 协议；测试 `test/provider`、`test/session`
- workflow 路径：`docs/workflow.md` §7 bug-fix flow + §7.1 八部分修正方案

---

## 第一部分：现象与复现

### 1.1 现象

用户以**自定义 provider + 仅填模型名**（无 `limit`/`reasoning` 元数据）运行长任务时，
assistant 消息的 `reasoning + output` 恒等于 **32,000**，`finish = length`，
`MessageOutputLengthError` 正确上报但任务被反复截断重派，无法推进。
同一模型在内置 provider 目录下（`zhipuai-coding-plan`）正常继承
`output = 131072`。

生产实证（2026-11-02，本机只读检查，全部在本用户环境完成）：

- **对照组**：本机 `~/.config/opencode/opencode.jsonc` 只覆写 `zhipuai-coding-plan` 的
  baseURL，无额度配置；本地 `opencode-dev.db` 中 7,270 条
  `glm-5.3-flash` assistant 消息，3 条 `finish=length` 的 token 总额恰为
  **131072**（如 131068+4）——目录元数据继承路径正常，length 终态如实上报。
- **触发组（RED，wire 级）**：用仓库 dev 源码（`transform.ts` 与 issue 引用的
  beta.17 逐字相同；`~/.opencode/bin` 旧分支二进制亦比对一致）+ 复刻 issue 的
  provider 形状（`models: { "glm-5.3-flash": { "name": "GLM-5.3-Flash" } }`，
  无 limit），对本地 mock `/v1/chat/completions` 抓 wire 请求：

  ```text
  WIRE: {"path":"/v1/chat/completions","has_max_tokens":true,"max_tokens":32000,"model":"glm-5.3-flash"}
  ```

- **第二处缺陷同框确认**：helper 矩阵直接调用显示已知 131072 额度的**非
  reasoning** 模型同样返回 32000（`min(131072, 32_000)`）。
- **逃生通道确认**：显式 `outputTokenMax = 64000` 时返回 64000，用户显式
  覆盖路径正常。
- **服务端默认行为探针**（2026-11-04，本机网关）：省略 `max_tokens` 请求无限
  重复生成任务，流式 570 秒持续输出 72,757 字符（约 4.5–6 万 token）仍无
  `finish_reason`——被探针主动掐断，非服务端终止。结论：该 provider 省略时
  没有小的服务端默认；不发送 ≠ 无限生成，真上限未探出，方案对服务端默认
  不做假设。

影响范围：

- 影响所有"配置层未声明 `limit.output`"的自定义 provider 模型，以及所有已声明
  额度但 `capabilities.reasoning = false` 的模型；
- 不影响：reasoning 且已知额度的模型（前序修复已覆盖）、用户显式
  `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX` 覆盖、`finish=length →
  MessageOutputLengthError` 终态链路；
- 频次：配置形状触发即必现。

### 1.2 最小复现

```bash
# mock：记录 wire 请求 max_tokens 的 OpenAI 兼容端点（127.0.0.1:4599）
# 项目 opencode.json：provider.zhipu.models 仅含 { "glm-5.3-flash": { "name": ... } }
bun packages/opencode/src/index.ts run --model zhipu/glm-5.3-flash "say ok"
# 期望（修复后）：wire body 不含 max_tokens 键
# 实际（修复前）：max_tokens: 32000
```

helper 级复现（`packages/opencode`）：

```ts
ProviderTransform.maxOutputTokens(model({ output: 0 }, /*reasoning*/ true))
// 现状 32000；期望 undefined
ProviderTransform.maxOutputTokens(model({ output: 131_072 }, false))
// 现状 32000；期望 131_072
```

### 1.3 出错代码路径与预期/实际行为

- `packages/opencode/src/provider/transform.ts:1507-1512`
  `maxOutputTokens`：`limit.output === 0 → OUTPUT_TOKEN_MAX`（32k）；
  非推理 → `min(limit.output, OUTPUT_TOKEN_MAX)`。
- 调用链：`session/llm/request.ts:97` → `normalizeReasoningBudget`（要求正整数）
  → `transportMaxOutputTokens` → AI SDK `streamText({maxOutputTokens})`
  / native `generation.maxTokens` → wire `max_tokens`/`max_output_tokens`。
- 关联：`session/overflow.ts:16-19` 用同一函数推导压缩保留区与溢出判定，
  未知额度时被同一个伪造数值缠上。
- 预期：无配置 ⇒ 不注入客户端限制（不发送该参数），服务端默认生效；
  实际：静默注入 32000。

---

## 第二部分：根因分析

**根因**：`OUTPUT_TOKEN_MAX = 32_000` 是 models.dev 目录覆盖不全时代的历史
fallback，在前序修复（Issue #1/#2）只放开 reasoning 路径后，仍剩两条静默注入
路径：

1. `limit.output === 0`（配置未知）→ 直接 fallback 32k；
2. `limit.output > 0` 但 `capabilities.reasoning = false` → 32k 夹逼。

**症状 vs 根因**：模型名/provider 别名对不上目录导致元数据缺失是**诱因**
（issue 已记录 `zhipu` 不在 models.dev、合并逻辑只在同 provider 内继承），
但即使元数据补全，路径 2 依旧存在——把诱因当根因修（比如给 `zhipu` 加目录
条目）治不了路径 2，也不解决任何未知 provider。**根因是"客户端把'未知'
编码成一个具体数值"**：配置层 `output: 0` 的语义是"未知"，transform 层却把它
具体化为 32000 并写进 wire 请求，伪装成已知能力。

前序修复的关系：`subagent-fix-output-length.md` 修的是"截断被误报成功"和
"reasoning 模型额度被砍"；本修复处理同一函数里剩下的两条 fallback 路径，
属其明确记录的遗留面（该文档第四部分新规则保留 `output=0 → fallback` 分支
并注明"历史遗留"）。

### 2.1 第二轮评审发现的四处回归（PR #105 review 2）

第一轮实施移除 32k 后，在四处下游引入了新缺陷。共同的根因是**「32k 常量
消失」改变了下游隐式依赖的数值区间**，而第一轮论证只核对了 wire 形状与
原有用例逐值不变，没有枚举「`maxOutputTokens` 返回值域变化后，consumer 的
不变量是否仍成立」：

1. **`usable()` 归零（P1）**：无 `limit.input` 时 `usable = context − envelope`。
目录中 297 个非推理模型的形状是 `output ≥ context`（"无单独输出上限"的目录
约定，如 kimi-k2 128k/128k），另有 609 个推理模型在 dev 上已如此。旧 32k 夹逼
让 `context − 32k > 0`；移除后 `envelope = context`，`usable = 0` →
`willOverflow: size ≥ 0` 恒真 → 压缩 → `full ≥ 0` 仍真 → `stopForInput()`，
首轮即中止（合并树实测 `turn 1 never completed`）。另有 50 个小上下文模型
（ctx ≤ 20k）在 20k 缓冲下同样为 0（dev 上亦然，预存）。第一轮测试全用
`output < context` 的 fixture，未覆盖该形状。
2. **`reserve` 丢失 override（P1）**：第一轮把 input 分支的 reserve 改为直读
`limit.output`，`outputTokenMax` 不再参与：`input=15k, output=32k, override=4k`
从 dev 的 10,904 跌到 0。
3. **`normalizeReasoningBudget` 早返回（P1）**：`maxOutputTokens` 为 undefined
时整体 `return input.options`，把本不依赖 envelope 的校验（有限正整数、provider
最小下限 1024）一并跳过，`budgetTokens = 512 / 0 / -1 / NaN` 直接透传。
4. **native Anthropic `limits` 缺失（P1）**：`limits?.output ?? 4096` 把「缺失」
折成「已知 4096」，`outputLimit > 0` 分支绕过了 budget 加回：`limits` 缺失 +
`budget_tokens = 16000` 发出 `max_tokens: 4096`（必 400）；`generation.maxTokens = 0`
原样写出 0。第一轮的测试 `anthropicRoute(undefined)` 恰未带 budget，假绿。

---

## 第三部分：参考实现对照

本修复属接口契约语义修正，对照两处外部行为契约：

1. **AI SDK 契约**（`@ai-sdk/anthropic@3.0.111`）：`maxOutputTokens == null`
   时已知模型用声明额度、未知模型回落 **4096 并发 compatibility warning**
   （`dist/index.js:3488-3498`："Set maxOutputTokens explicitly to override
   this limit"）。即上游 SDK 自己的语义就是"不传 ⇒ 由适配器按已知能力/保守
   默认处理，并**显式告知**"，而不是客户端硬编码一个伪装已知的 32k。
   `@ai-sdk/openai-compatible@2.0.54` 对 undefined 直接经
   `JSON.stringify` 丢键，wire 不含 `max_tokens`。
2. **fork 自身先例**：`plugin/github-copilot/copilot.ts:343-345`、
   `plugin/codex.ts:572`、`plugin/cerebras.ts:8` 已在特定模型上
   `output.maxOutputTokens = undefined`（注释 "omit maxOutputTokens for gpt
   models"）——undefined 通道是既有受支持的形态，本修复把该能力从插件特例
   提升为核心默认策略。

差异点即根因确认：opencode 在 SDK 之前就把 32k 写进 `maxOutputTokens`，
SDK 的"unknown ⇒ 显式警告 + 保守默认"机制被短路。

---

## 第四部分：修复方案

### 4.1 新语义：`maxOutputTokens(model, outputTokenMax?) → number | undefined`

`undefined` 语义 = "无已知客户端上限，不发送参数，服务端默认生效"。
**不引入任何替代常数。**

```text
函数：maxOutputTokens(model, outputTokenMax?) -> number | undefined

Requires:
  - model.limit.output ≥ 0
  - outputTokenMax 若存在则为正整数（RuntimeFlags positiveInteger 已校验）

Ensures:
  - outputTokenMax 存在时：返回正数且 ≤ outputTokenMax；
    其中 limit.output > 0 时返回 min(limit.output, outputTokenMax)；
    limit.output = 0 时返回 outputTokenMax（显式覆盖对未知额度同样生效——
    这是既有逃生通道，回归测试 L6221 "override 48000 → 48000" 锚定，不得
    因 undefined 语义被切断）
  - 「已知额度」= `knownOutputLimit(limit.output)`：有限正数才算已知（0 是目录
    的未知形状，负数/NaN/Infinity 为畸形值，一律按未知处理）
  - outputTokenMax 不存在时：
      已知额度 → 恰返回 limit.output（不再按 reasoning 分叉）
      否则 → 返回 undefined
  - 已知额度（limit.output > 0）时返回值 ≤ limit.output（已知额度是服务
    能力边界，永远不被客户端放大）；undefined 不是数值，不受此界约束，也不
    得被下游当作 0 或任何数值解释
```

### 4.2 各下游点

| # | 位置 | 改动 |
|---|---|---|
| 1 | `transform.ts:1507` `maxOutputTokens` | 返回类型 `number \| undefined`，按 4.1 规约重写 |
| 2 | `request.ts:97-112` | `coreMaxOutputTokens` 可为 undefined：`normalizeReasoningBudget` 在 envelope 为 undefined 时**只跳过依赖 envelope 的夹逼**（safeCap/wireCap、Anthropic 隐式预算检查），仍执行与 envelope 无关的校验——数值 budget 须为有限正整数、须 ≥ 已知 provider minimum（这些是 API 性质，不是输出上限的性质；评审轮 2 修正）；`transportMaxOutputTokens` envelope 为 undefined 时直接返回 undefined（预算相减无意义） |
| 3 | AI SDK 路径 `llm.ts:328` | `streamText({ maxOutputTokens: undefined })` 已有类型通道（`CallSettings.maxOutputTokens?`），SDK 丢键不发送；codex/cerebras/copilot 插件已用同一形态，无改动 |
| 4 | native 路径 | `native-request.ts` generation 构造已有 undefined 剔除；协议层 `openai-chat/openai-responses/gemini` 均 `generation?.maxTokens` 透传省略（Bedrock `inferenceConfig` 在全 undefined 时整体省略，Gemini/OpenAI JSON 丢键）。**例外：Anthropic Messages 协议必填，且有两处独立处理**：(a) AI-SDK 路径——SDK 对未知模型回落 4096 + compatibility warning，若有 numeric thinking budget 则 wire = 4096 + budget（适配器声明组合，非静默）；(b) native 路径——`anthropic-messages.ts:510` 的 `?? 4096` 兜底**在 `defaults.limits.output = 0` 时不生效**（`??` 不跳过 0，而 `native-request.ts:162` 无条件传 `output: model.limit.output`），直接省略 envelope 会发出 `max_tokens: 0`。因此协议层须区分**配置值**与**兜底值**：`knownOutputLimit = configured 有限且 > 0 ? configured : undefined`（缺失 `limits`、0、负数、NaN 都是未知，`?? 4096` 把缺失折成已知 4096 是评审轮 2 抓到的缺陷）；`resolved = (generation.maxTokens 有限且 > 0 ? 它 : undefined) ?? knownOutputLimit ?? max(4096, budget + 4096)`。Anthropic 要求 `max_tokens > budget_tokens`，兜底值随 thinking budget 增长，与 ai-sdk 侧未知模型的 `4096 + budget` 同一总数；已知额度路径的 generation 值由调用方按 budget 调整，协议层不动。既无可用电位也无合法 `maxTokens` 时打一条 warning（含两个原始值）。实施时两条路径都必须有 wire 断言，不能只测 ai-sdk 侧 |
| 5 | `overflow.ts` `usable` | 评审轮 2 重写。`envelope = maxOutputTokens(model, override)`（未知 → undefined）；`reserve = cfg.reserved ?? min(COMPACTION_BUFFER, envelope ?? COMPACTION_BUFFER)`。**有 `limit.input`**：`usable = max(0, input − reserve)`——override 重新参与 reserve（评审轮 2 修复，恢复 dev 语义：`input=15k/output=32k/override=4k → 10,904`）。**无 `limit.input`**：envelope 已知且 `< context` → `context − envelope`（不变）；否则（未知、或 `output ≥ context` 的"无单独输出上限"目录形状）→ `max(0, context − min(reserve, floor(context / 2)))`——派生 reserve 以半窗为上限，保证 `usable > 0`；显式 `cfg.reserved` 原样使用。该兜底治三类归零：297 个本 PR 回归的非推理模型、609 个 dev 上已归零的推理模型、50 个 `ctx ≤ 20k` 的小上下文模型（合并树目录全量复算：`usable = 0` 从 906 降到 0）。既有三个数值锚定（272_000 / 252_000 / 336_000）逐值不变 |
| 6 | 诊断日志 | `request.ts` 在 `chat.params` 插件 hook **之后** logInfo 一条，记录的是**传输输入层**参数（core 交给 LLM client 的值；适配器层替换——如 Anthropic 补 4096 或 `4096 + budget`——不在此日志内，由适配器自己告警；hook 可改写/清空 `maxOutputTokens`，之前的日志会把已被插件清掉的值报成 core 来源）：`provider/model`、最终生效值 `params.maxOutputTokens ?? "omitted"`、core 值 `coreMaxOutputTokens ?? "omitted"`（区分 Anthropic 减 budget 前后的两个数）、来源 ∈ {`explicit-flag`, `model-declared`, `omitted-server-default`, `plugin-override`}。`plugin-override` = hook 返回值 ≠ hook 入参；其余三桶与 issue 期望行为的对应："用户覆盖"→`explicit-flag`；"目录 + provider metadata"→`model-declared`（两者在 `provider.ts` 合并进同一字段，请求时不可区分，区分两者不影响"不把未知伪装成已知"的验收义务）；"服务端默认"→`omitted-server-default`。可测性：来源判定抽成纯函数 `outputTokenMaxSource(model, override, transport, effective)`导出（四个入参显式传、不用默认参数——`effective` 显式 `undefined` 必须表示"插件清掉了"而非回落到 `transport`），日志只打印其结果；测试断言纯函数而非捕获日志（现有测试 harness 无 log 捕获设施） |
| 7 | `transform.ts:2025` `budgetVariants` / `:2157` `catalogOutputLimit` | **保留 32k**：这是用户主动选 numeric variant 时的预算建议构造，属"用户已选择参与"的场景，且这些预算经显式变体进入请求，非静默限制。文档记录其与 `maxOutputTokens` 语义分叉的理由 |
| 8 | `session/llm.ts:33` re-export | 删除（全仓无 consumer，grep 确认）；`OUTPUT_TOKEN_MAX` 常量保留在 `transform.ts` 供 §4.2-7 使用 |

### 4.3 不修什么（明确排除）

- **模型元数据合并/目录继承**（`zhipu` 不在 models.dev、同名模型跨 provider
  不继承）：issue 描述的诱因，但补目录/放宽继承是独立契约变更，且不解决
  路径 2。用户侧既有逃生通道：显式填 `limit` 或设 `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX`。
- **`context=0` 跳过压缩预检**：issue 点名为"相关问题"但明确要求分别处理；
  属 #83/#84 压缩恢复范畴。
- **`finish=length → MessageOutputLengthError` 链路**：前序修复已正确，仅回归
  保护，不改。
- **服务端默认值大小**：不发送参数 ≠ 服务端无限生成；不做任何对服务端默认
  的假设，验收只看 wire 与适配器行为。
- **native 路径已知额度的 budget 不加回**：`transportMaxOutputTokens` 对 Anthropic 减 budget 的前提是「传输层加回来」，AI SDK 确实加（`max_tokens = maxOutputTokens + budget`），native 协议层不加——已知额度下 native 的 wire `max_tokens = limit − budget`，比 AI-SDK 路径少一个 budget。这是 #1/#2 修复遗留的既有偏差，本修复只在未知额度回落值上加 budget（4.2-4），不改已知额度路径的行为，避免扩大本 PR 的行为变化面。

### 4.4 修改后的预期行为（走 1.2 复现）

- 无 limit + 无 override：wire 请求**不含** `max_tokens`；日志出现
  `omitted-server-default`。
- `limit.output=131072` 非 reasoning：wire `max_tokens: 131072`。
- 无 limit + 显式 override 64000：wire `max_tokens: 64000`（与现状一致）。
- `finish=length` 依旧 `MessageOutputLengthError`。
- native Anthropic + 无 limit：wire `max_tokens: 4096`（协议必填的显式回落，
  守卫见 4.2-4b）。
- native Anthropic + 无 limit + thinking budget B：wire `max_tokens: 4096 + B`、
  `budget_tokens: B`（满足 `max_tokens > budget_tokens`，与 ai-sdk 侧未知模型同一总数）。
- 插件在 `chat.params` 清掉 `maxOutputTokens`（codex/cerebras/copilot）：日志
  `source=plugin-override`、`maxOutputTokens=omitted`、`core=<原值>`。
- 目录形状 `output ≥ context`（kimi-k2 128k/128k）：`usable = context − min(20k, floor(ctx/2))`
  （128k → 108k），首轮正常到达 provider，连续两轮完成（prompt 级回归）。
- `input=15k, output=32k, override=4k`：`usable = 10,904`（与 dev 一致）。
- envelope 未知 + `budgetTokens = 512/0/-1/NaN`：本地 fail（provider minimum / positive integer）。
- native Anthropic `limits` 缺失 + `budget_tokens = 16000`：wire `max_tokens: 20096`；
  `generation.maxTokens = 0`：回落 4096 而非写出 0。

---

## 第五部分：正确性论证

**根因消除**：两条静默注入路径在 `maxOutputTokens` 内被整体移除——未知编码
为 `undefined` 并在传输层保持 undefined（SDK `JSON.stringify` 丢键、native
协议省略字段），"未知"不再可能在 wire 上具体化为任意数值。32k 常量仅存于
variant 预算建议（用户显式参与场景），静默路径为零。

**不变量保持**（评审轮 2 后重写——第一轮论证漏掉了 `usable() > 0`，正是 P1 回归的来源）：

- `maxOutputTokens`：返回值非 undefined 时 ≤ 已知额度（已知额度直返；override
  走 `min`）；override + 未知额度返回 override（escape hatch，见 4.1）。`knownOutputLimit`
  把 0/负数/NaN/Infinity 统一归入未知，使「未知 ⇒ undefined」在畸形输入下仍成立。
- `normalizeReasoningBudget`：校验分两层。(a) envelope 无关层——数值 budget 有限正整数
  （任何 envelope 下都成立，先于一切执行）；(b) envelope 相关层——safeCap/wireCap 夹逼与
  Anthropic 隐式预算检查，仅 envelope 已知时执行。provider minimum 的位置：envelope 已知时
  保持在原夹逼循环内的位置（`variant = max` 分支会**替换** budget，替换前不应因原值 below-minimum
  失败——第一轮重排曾把该检查提前，被自己识破）；envelope 未知时没有替换，原值即发出，故在
  早返回前执行。两层互不重叠，已知 envelope 路径与第一轮前的控制流逐行相同。
- `transportMaxOutputTokens`：envelope undefined 时先于 budget 相减 early-return，
  杜绝 NaN 进 wire（不变）。
- **`usable()` 的三条不变量**（4.2-5）：
  - I1 `context > 0 ⇒ usable > 0`（除非显式 `cfg.reserved ≥ context`，那是用户选择）。
    证明：有 input 时 `usable = input − reserve`，reserve ≤ min(20k, envelope)，当
    `input ≤ reserve` 时可能 ≤ 0——这是**声明了 input 上限的模型**的真实约束（input 分支
    在 dev 上同样可为 0，本修复不改变该分支语义，只恢复 override 参与）。无 input 时：
    envelope 已知且 `< context` ⇒ `context − envelope > 0`；否则
    `context − min(reserve, floor(context/2)) ≥ context − floor(context/2) ≥ 0`，
    等号仅在 `context ≤ 1` 时成立。合并树目录全量复算 `usable = 0` 为 0 个。
  - I2 `usable ≤ context`：所有分支都是 `context − 非负数`。
  - I3 已知 envelope `< context` 时 `usable = context − envelope` 与第一轮前逐值相同
    （272_000 / 252_000 / 336_000 三锚点）。
  - reserve 对 override 单调：override 变小 ⇒ envelope 变小 ⇒ reserve 变小 ⇒ usable 变大
    （input 分支）/ 不变（无 input 分支，envelope < context 时 usable = context − envelope 变大）。
- Anthropic 必填适配器：`resolved = requested ?? known ?? max(4096, budget + 4096)`。
  `max_tokens > budget_tokens` 恒成立：requested/known 由调用方保证（已知路径的 envelope
  已扣 budget）；兜底显式加 budget。缺失 `limits` 不再被折成已知 4096。

**无回归引入**：受影响面 = `maxOutputTokens` 全部调用方（request prep、overflow）、
`normalizeReasoningBudget` 调用方、native Anthropic 协议。已知 envelope 且 `output < context`
的模型：wire 与 usable 逐值不变；已知 envelope 且 `output ≥ context` 的模型：wire 不变
（直返 output），usable 从 0（本 PR 第一轮）/ dev 的 `context − 32k` 变为 `context − min(20k, ctx/2)`
——相对 dev 收紧 ≤ 12k，相对归零是修复。第六部分回归清单兜底，其中 prompt 级双轮用例
是第一轮缺失的端到端锚点。

**无回归引入**：受影响面 = `maxOutputTokens` 全部调用方（request prep、
overflow）与两个测试组；reasoning 已知额度路径（前序修复的验证面）行为
逐位不变（`limit.output` 直返分支相同）；override 路径相同；插件
`chat.params` 的 `maxOutputTokens: number | undefined` 类型本就容纳
undefined。第六部分回归清单兜底。

---

## 第六部分：测试用例清单

| 类型 | 用例描述 | 状态（修复后回填） |
|------|---------|------------------|
| 回归 | helper 矩阵改造：`transform.test.ts` "keeps the 32k default for non-reasoning" → 改写为 "returns the declared output limit for non-reasoning models"（期望声明额度全额）；"uses a positive fallback when output zero" → 拆为 "keeps the explicit override as the escape hatch for unknown output limits"（48000 → 48000）与 "omits the client limit when the model declares output zero without an override"（期望 `undefined`，reasoning 与非 reasoning 双断言） | 已改（RED 先行验证 2 例，M1 后转绿） |
| 回归 | `variants` 路径不变："generates positive built-in Anthropic numeric variants when output is zero" 保持通过（budgetVariants 仍基于 OUTPUT_TOKEN_MAX 构造建议） | 已跑：transform.test.ts 601 pass / 0 fail |
| 回归 | `overflow.ts`：既有 usable 三个数值锚定（L376/L383/L394）**逐值相等**（272_000 / 252_000 / 336_000，4.2-5 已知额度分支不变）；新增 "falls back to the compaction buffer when the output limit is unknown (#98)"：未知额度 + 无 input ⇒ `context - 20_000 = 380_000`；未知额度 + 有 input ⇒ `input - 20_000 = 252_000` | 已改/已加（RED 先行验证，M2 后转绿；compaction.test.ts 74 pass / 0 fail） |
| 新增 | **wire 级**：自定义 provider（仅 name，无 limit）+ 无 override ⇒ 真实序列化请求 body **不含** `max_tokens` 键（`llm.test.ts` Bun.serve + `waitRequest` 捕获通道，config 手写无 limit 的模型条目） | 已加（RED 先行验证 32000→改键缺失，M1 后转绿） |
| 新增 | wire 级：已知 131072 非 reasoning 模型 ⇒ body `max_tokens === 131072`（SDK/adapter 未重新注入 32k） | 已加（RED 先行验证 32000，M1 后转绿） |
| 新增 | wire 级：显式 `flags.outputTokenMax = 64_000`（经 `drainWith(llmLayerWithExecutor({flags}))`）+ 未知额度 ⇒ body `max_tokens === 64_000`（用户显式上限对未知模型继续生效）。测试标注 30s 超时：隔离 runtime 构建在负载高的共享机上可能超过 bun 默认 5s | 已加（修复前后均通过，preservation anchor） |
| 新增 | normalizeReasoningBudget：envelope undefined + options 含 numeric budget ⇒ 原样返回不 throw（skip 分支，transport 同断言 undefined 无 NaN）；envelope defined 的既有 fail 分支全部保持通过 | 已加（RED 先行验证，M1 后转绿） |
| 新增 | transportMaxOutputTokens：envelope undefined + Anthropic thinking budget 存在 ⇒ 返回 undefined（无 NaN 产生）——并入上一条 skip 用例双断言 | 已加 |
| 新增 | **native Anthropic 0 值守卫**：`packages/llm/test/anthropic-output-limit.test.ts`（新文件，协议级 `LLMClient.prepare` 直接断言序列化 body）：`limits.output = 0` + 无 generation.maxTokens ⇒ `max_tokens === 4096`（RED 先行验证实际发出 0）；无 limits ⇒ 4096；显式 `generation.maxTokens = 8192` ⇒ 8192 胜过回落 | 已加（位于 llm 包协议级而非 `llm-native.test.ts`——该文件只测 opencode 侧 request 映射，不触协议序列化；3 pass / 0 fail） |
| 新增 | 诊断来源纯函数：`outputTokenMaxSource` 三桶断言——无额度无覆盖 ⇒ `omitted-server-default`；已声明额度 ⇒ `model-declared`；flags 覆盖 ⇒ `explicit-flag`（含 override+未知 ⇒ `explicit-flag`） | 已加（transform.test.ts 独立 describe，3 断言组） |
| 新增（评审轮） | **native Anthropic 未知额度 + thinking budget**：`limits.output = 0` + `budgetTokens = 16000` ⇒ body `max_tokens === 20096` 且 `thinking.budget_tokens === 16000`；sub-4096 budget（1024）⇒ `5120`；已知额度 64000 + budget 16000 ⇒ `max_tokens === 64000`（已知路径不动）。RED 验证：去掉 budget 加回后前两例实际发 4096 | 已加（`anthropic-output-limit.test.ts` 扩至 6 例，falsify 通过） |
| 新增（评审轮） | `outputTokenMaxSource` 第四桶：插件清掉值（transport 131072 → effective undefined）⇒ `plugin-override`；插件写入值（undefined → 8192）⇒ `plugin-override`；减 budget 后的 transport 值原样返回 ⇒ 仍为 core 桶 | 已加（transform.test.ts） |
| 新增（评审轮 2） | **`usable()` 归零回归**：`output ≥ context`（128k/128k 推理/非推理 → 108_000；100k/200k → 80_000）、小上下文（8k/未知 → 4_000；480/480 → 240）、`output = -1` 按未知（→ 108_000）、override 参与 input 分支 reserve（`input=15k/output=32k/override=4k → 10_904`，未知 + override 同值）、显式 `compaction.reserved` 原样使用（128k/5000 → 123_000；8k/5000 → 3_000）。RED 先行：当前代码分别得 0 / 0 / 128001 / 0 / 0 | 已加（compaction.test.ts `usable` 组 15 例，全绿） |
| 新增（评审轮 2） | **prompt 级双轮回归**：`sharedWindowCfg`（`output === context = 100k`，无 input）连续两轮 `prompt.prompt → llm.text → loop`，每轮 finish=stop 且无 error，第二轮请求到达 provider。RED 先行表现为 `turn 1 never completed`（预检中止，provider 未被调用）；falsify：把无 input 分支改回 `max(0, context − envelope)` 立刻 RED | 已加（prompt.test.ts） |
| 新增（评审轮 2） | `normalizeReasoningBudget` envelope 未知时的基础校验：`budgetTokens = 0 / -1 / NaN / 1024.5` ⇒ throw `/positive integer/`；`512`（< Anthropic 1024）⇒ throw `/below the provider minimum/`；`1024` 原样透传。RED 先行：两条 `did not throw`；falsify：去掉早返回前的 minimum 检查该用例即 RED。另：skip 用例改为先 `structuredClone` 快照再 `toEqual`，避免同引用返回恒真 | 已加（transform.test.ts） |
| 新增（评审轮 2） | native Anthropic：`limits` **缺失** + `budget = 16000` ⇒ `max_tokens 20096`（RED 先行得 4096）；`generation.maxTokens = 0` ⇒ 回落 4096 而非写出 0（RED 先行得 0） | 已加（anthropic-output-limit.test.ts 扩至 8 例） |
| 回归 | 既有 `finish=length → MessageOutputLengthError` 断言全部保持通过（不新增，不放松）；request-prep 组（known-limit Anthropic envelope 组合）逐值不变 | 已跑：session 套件 731 pass / 0 fail（含全部 length 终态用例） |

## 第七部分：代码更新清单

| 文件 | 函数 / 行号 | 改动概述 | 状态（修复后回填） |
|------|------------|---------|------------------|
| `packages/opencode/src/provider/transform.ts` | `maxOutputTokens` / `knownOutputLimit`（新增） | 返回 `number \| undefined`，删两条 32k fallback 路径；override + 未知 ⇒ override；评审轮 2：`knownOutputLimit` 把 0/负数/NaN/Infinity 统一归入未知 | 已改：commit `0ecd670535` + 评审轮 2 |
| `packages/opencode/src/provider/transform.ts` | `outputTokenMaxSource` / L1525（新增） | 诊断来源纯函数：`explicit-flag` / `model-declared` / `omitted-server-default` / `plugin-override`（评审轮加第四桶；四入参显式传，无默认参数） | 已改 |
| `packages/opencode/src/provider/transform.ts` | `normalizeReasoningBudget` | 评审轮 2 重排：有限正整数校验前置（任何 envelope）；envelope 未知时另执行 provider minimum 检查后早返回（浅拷贝）；envelope 已知路径控制流与重排前逐行相同（minimum 检查留在夹逼循环内 `variant = max` 分支之后） | 已改（评审轮 2） |
| `packages/opencode/src/provider/transform.ts` | `transportMaxOutputTokens` / L1731 | envelope undefined 时先于 budget 相减 early-return，杜绝 NaN | 已改 |
| `packages/llm/src/protocols/anthropic-messages.ts` | `fromRequest` | `knownOutputLimit`（configured 有限正数）与兜底值分离；`resolved = requested(有限正数) ?? known ?? max(4096, budget + 4096)`；既无可用电位也无合法 maxTokens 时 warning（含原始值）；`lowerThinking` 提前 | 已改（评审轮 1 + 2） |
| `packages/opencode/src/session/llm/request.ts` | L97-160 | undefined 贯通 + `chat.params` **之后** `logInfo("llm output limit")`（最终 `params.maxOutputTokens ?? "omitted"`、`core` 字段、source 四桶，评审轮从 hook 前移到 hook 后） | 已改 |
| `packages/opencode/src/session/overflow.ts` | `usable` | 评审轮 2 重写（4.2-5）：envelope 经 `maxOutputTokens`（含 override）；reserve = `reserved ?? min(20k, envelope ?? 20k)`；无 input 分支 envelope 已知且 `< context` → `context − envelope`，否则 `context − min(reserve, floor(ctx/2))`，显式 reserved 原样 | 已改（评审轮 2） |
| `packages/opencode/src/session/llm.ts` | L33 | 删除 `OUTPUT_TOKEN_MAX` re-export（全仓无 consumer，grep 确认） | 已改 |
| `packages/opencode/test/provider/transform.test.ts` | maxOutputTokens / outputTokenMaxSource / normalizeReasoningBudget describe | helper 矩阵按新契约改写 + undefined 断言 + 来源四桶；评审轮去掉两处多余的 `undefined as unknown as number`、normalize 工厂 `as any` → `as unknown as Provider.Model` | 已改 |
| `packages/opencode/test/session/llm.test.ts` | wire 用例区 | 新增 3 条 wire 级用例（无 limit 不发送 / 非 reasoning 全额 / override+未知生效） | 已改 |
| `packages/opencode/test/session/compaction.test.ts` | `usable` 组 | 未知额度两分支用例 + 既有数值锚定保持 + 评审轮 2 的 5 组归零/override/reserved 用例 | 已改 |
| `packages/opencode/test/session/prompt.test.ts` | `sharedWindowCfg` + 双轮用例 | 评审轮 2 新增：`output === context` 模型连续两轮到达 provider（预检不中止） | 已改（评审轮 2） |
| `packages/llm/test/anthropic-output-limit.test.ts` | 新文件 | native Anthropic 0 值守卫 ×3 + budget 加回 ×3 + 评审轮 2（limits 缺失 + budget → 20096；maxTokens=0 → 4096）共 8 例；star import 改命名导入（AGENTS.md） | 已改（替代原计划的 `llm-native.test.ts`，理由见第六部分） |

## 第八部分：文档更新清单

| 文档路径 | 要改什么 | 状态（修复后回填） |
|---------|---------|------------------|
| `docs/fixes/subagent-fix-output-length.md` | 第四部分"新规则"保留的 `output=0 → OUTPUT_TOKEN_MAX fallback` 分支标注被本修复取代（防止后人按旧文档恢复） | 已改（标注 deprecated 指向本文档） |
| `AGENTS.md` | 新增「Provider Output Limits」一节（仓库内跟踪的 agent 契约文件；`CLAUDE.md` 是本地 exclude 文件，评审者不可见——评审轮 2 指出）：`maxOutputTokens` undefined 语义、`knownOutputLimit`、override 语义、`usable()` 预检不变量、`normalizeReasoningBudget` 两层校验、适配器必填字段的声明责任 | 已改（评审轮 2） |
| `docs/devlog/2026-11-02-provider-output-token-max-fallback.md` | 修复日志 + 度量表 | 已改 |

本修复触及对外行为契约（wire 请求形状、`maxOutputTokens` 签名），文档清单
不允许可写"无"。

# 子计划：`comprec-2-progressive-summary` — 摘要输入超限的渐进分段恢复与失败回合治理

本子计划隶属 `compaction-recovery`（延续 `comprec-1-restoration`），聚焦 V1 会话引擎（`packages/opencode` 及共享 `packages/llm`、`packages/schema`、`packages/client` 生成物；V2 `packages/core/src/session/compaction.ts` 非本项目范围，保持零修改），对应 Issue `#121` 与 `#84`。

## 权威契约与设计文档

- **完整根因分析、架构/细化设计与 Codex 执行派工单**：[session-fix-compaction-progressive-recovery.md](../../../fixes/session-fix-compaction-progressive-recovery.md)（含 §4.1 数据结构、§4.2 P1–P9 状态机、§4.3 架构正确性论证、§4.4 非平凡函数细化与论证、§6 测试与必选 PBT 清单、§7 允许改动文件与零修改禁区、附录 A 派工单）
- **既有主架构与细化基线**：[architecture.md](../architecture.md) · [detailed-design.md](../detailed-design.md) · [session-fix-summary-retained-count.md](../../../fixes/session-fix-summary-retained-count.md)
- **Step 0 契约对照审核清单（10 节模板）**：[expectations.md](../../../audits/comprec-2-progressive-summary/expectations.md)

## 核心增量摘要

1. **隐藏失败回合序列化治理**：与 `MessageV2.assistantVisible` 互补——隐藏失败 assistant 省略 `reasoning`、完整保留所有 `tool` 调用与结果/错误、封顶局部 `text`（`FAILED_ASSISTANT_TEXT_MAX_CHARS = 2_000`），并折叠连续纯空/纯 reasoning 失败回合为单行；原 DB 记录零破坏。
2. **发送前预检 + 有界尾部搬移 + 渐进分段折叠（`# Step P1:` – `# Step P9:`）**：预检超窗时跳过必败首发；尾部搬移保留既有 5%–25% 兼容路径并在 `cap-below-target`/`tail_turns: 0`/单消息超窗时自动升级为有界渐进分段折叠（含 UTF-16 代理对安全无损单字段切分与滚动摘要再浓缩）。
3. **零 DB 迁移持久化断点与耗尽门禁**：在 `CompactionPart` 追加可选 `checkpoint`（`head_end_message_id` / `last_message_id` / `last_char_offset?` / `summary` / `chunks_completed` / `effective_budget?` / `updated`）与 `exhausted`（`attempts` / `reason` / `fingerprint` / `message` / `updated`）；中间段纯走 `llm.stream` 绝不写 `summary: true` 行，仅终段经 `SessionProcessor` 原子结算 `msg.n + finish = "stop"`；同指纹耗尽 0 调用短路，换模型/改配自动解除；`Session.fork` 同步重映射并清理 `exhausted`。
4. **独立双验证验收**：[expectations.md](../../../audits/comprec-2-progressive-summary/expectations.md) · `audit-report.md`（待 Step 5） · `decisions.md`（待 Step 5）

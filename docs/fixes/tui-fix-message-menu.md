# 修正方案 — tui：左键点用户消息即弹默认 Revert 的菜单（误触撤回对话与文件）

> 对应 issue #69（lihaokun/opencode）。方案已在 issue 中与维护者对齐（四条），本文档按 §7.1 八部分落成可执行稿。

## 第一部分：现象与复现

### 现象

TUI 中对用户消息松开鼠标左键（无选中文字时）即弹出 "Message Actions" 菜单，默认选中 **Revert**。点一下获取焦点、点一下停滚动、拖选没拖出范围，都会弹出；顺手回车就撤回这条消息之后的全部对话并回退文件改动，无确认、无恢复提示（`<leader>r` 可恢复但界面不说）。

### 最小复现用例

1. 会话里有一条自己的消息
2. 在消息上左键单击（无选中）

预期（修复后）：什么都不发生；右键单击才弹菜单，且默认项是 Copy；选 Revert 需经确认框。
实际（修复前）：菜单立即弹出且高亮 Revert。

### 出错代码路径

- `packages/tui/src/routes/session/index.tsx:1216-1227` — `<UserMessage onMouseUp={…}>`：无选中即 `dialog.replace(<DialogMessage>)`
- `packages/tui/src/routes/session/dialog-message.tsx:21-106` — 菜单顺序 Revert、Copy、Fork，首项即默认选中（DialogSelect `selected: 0`）
- `dialog-message.tsx:29-54` — Revert `onSelect` 直接 `session.revert`，无确认
- 事件源：`packages/tui/src/routes/session/index.tsx:1385`（`UserMessage` 内层 box `onMouseUp={props.onMouseUp}`，未区分鼠标键）

### 预期行为 vs 实际行为

| 动作 | 预期（issue 方案） | 实际 |
|---|---|---|
| 左键单击 | 无动作 | 弹菜单（默认 Revert） |
| 右键单击（有选中） | 复制选中 | （实验模式下已如此；非实验模式松开即复制——保持） |
| 右键单击（无选中） | 打开菜单 | 无反应 |
| 菜单默认项 | Copy | Revert |
| 选 Revert | 确认框（消息数 + `<leader>r` 提示 + 超 7 天警告）后执行 | 立即执行 |
| `<leader>g` 时间线菜单 | 同上 | 同左（同一 `DialogMessage`） |

## 第二部分：根因分析

**症状**：误触即撤回。

**根因（两层叠加）**：

1. **事件层**：`onMouseUp` 未区分鼠标键——任何键的松开都触发菜单。opentui 的 `MouseEvent` 自带 `button`（`@opentui/core/renderer.d.ts:140-164`，`MouseButton.LEFT=0/RIGHT=2`），只是这里没读。
2. **语义层**：菜单把**破坏性操作**（Revert 改对话 + 回退文件）排在首位并作为默认项，且执行前无确认。 Copy / Fork 才是无副作用的常规操作。

`handleUnrevert`（`index.tsx:1158-1167`，Confirm Redo）已是仓库内"破坏性操作加 DialogConfirm"的先例；Revert 缺同一层属于遗漏。

**不是根因**：`renderer.getSelection()?.getSelectedText()` 挡选中的判断正确且保留；DialogSelect 的"首项默认"机制无错，错在选项排列。

## 第三部分：参考实现对照

- 事件区分：`app.tsx:1095-1102` 已用 `evt.button !== MouseButton.RIGHT` 过滤右键（实验模式的复制路径），证明 button 字段可靠到达组件层。修复把同样的判断下沉到消息行。
- 破坏性确认：`DialogConfirm.show`（`ui/dialog-confirm.tsx:93-108`）返回 Promise，`handleUnrevert` 是完整调用范例。
- 双击/二次确认范式：`session.interrupt`（prompt/index.tsx:438-449）——本修复不涉及时序，仅在菜单内加一道显式确认。

## 第四部分：修复方案

### 1. 纯函数决策器（新文件 `packages/tui/src/routes/session/message-mouse.ts`）

```
messageMouseAction(input: { button: number; selectionText?: string | undefined }): "copy" | "menu" | "none"
```

- `button === LEFT` → `"none"`（无论是否有选中；选中复制由全局 mouseUp 复制路径负责，保持现状）
- `button === RIGHT` ∧ selectionText 非空 → `"copy"`（走 `Selection.copy`，与实验模式右键复制行为一致）
- `button === RIGHT` ∧ 无选中 → `"menu"`
- 其余（中键/滚轮）→ `"none"`

### 2. 消息行接线（`index.tsx` `UserMessage` 的 `onMouseUp`）

改签名为接收 `MouseEvent`；内部调用决策器：`none` → return；`copy` → `Selection.copy(renderer, toast, clipboard)` + `preventDefault/stopPropagation`；`menu` → 现有 `dialog.replace(<DialogMessage>)`。注意：非实验模式下全局 mouseUp（`app.tsx:1103-1107`）已做松开复制，右键无选中时全局路径 no-op（无 selection），组件层再开菜单，两者不冲突；实验模式下全局 onMouseDown 已复制并 stopPropagation，组件层 `copy` 分支实际走不到，保持一致。

### 3. 菜单重排 + Revert 确认（`dialog-message.tsx`）

- 顺序改为 **Copy、Fork、Revert**（默认选中 Copy）
- Revert `onSelect` 改 async：先 `DialogConfirm.show(dialog, "Confirm Revert", <文案>)`，确认后才执行现有 revert + setPrompt 逻辑
- 文案由纯函数 `revertConfirmMessage(input: { reverted: number; stale: boolean })` 生成：
  - 基础：`This will remove the {n} message(s) after this one and restore the file changes made in them. You can restore with <leader>r (or /redo) before sending a new message.`
  - `stale === true`（消息创建时间早于 `Date.now() - 7 天`，对应 snapshot `git gc --prune=7.days`，`packages/opencode/src/snapshot/index.ts:23`）追加一行：`This message is older than 7 days: its snapshot may have been pruned, and file changes may not be restorable.`
- 消息数 n 的口径（两轮 review 后定稿）：取所选消息及其之后、**当前可见**的消息条数（assistant 计入；会话已有活跃 revert 时，已隐藏的尾部不计），由调用方从 `sync.data.message[sessionID]` + `sync.session.get(sessionID).revert` 现算传入。口径演进见下方 Review 修复记录与第二轮修订。

### 4. 时间线同一菜单

`dialog-timeline.tsx:35-39` 复用 `DialogMessage`，第 3 条的改动自动生效，无须单独改。

## 第五部分：正确性论证

1. **根因消除**：误触路径的入口（任意键松开 → 菜单）被决策器收窄为"右键且无选中"；破坏性操作即使被打开也被默认项（Copy）与确认框双重隔离。两个根因层各有对应改动，不靠缩小菜单功能换取安全。
2. **不变量保持**：
   - 左键获取焦点、拖选文字、滚轮滚动：决策器返回 `none`，渲染层不再接管，行为与"点击只用于焦点/选字"一致；
   - 选中复制：左键路径不变（全局 mouseUp 处理），右键路径与实验模式行为一致；
   - Revert 的持久化语义零改动：确认后才调同一 `session.revert` + `setPrompt`，`<leader>r`/`/redo` 恢复通道不变；
   - 时间线入口与消息行入口汇聚到同一组件，二者行为保持一致（issue 方案第 4 条）。
3. **无回归引入**：第六部分用例覆盖三类入口（消息行左/右键、时间线）、确认框文案三态（n=1/n>1/stale）、Revert 确认后与取消后的分支；`UserMessage` 的其他消费路径（assistant 消息无 mouseUp）不受影响。

## 第六部分：测试用例清单（计划）

| 类型 | 用例描述 | 状态（修复后回填） |
|------|---------|------------------|
| 新增（纯函数） | `messageMouseAction`：左键（有无选中）→ none；右键有选中 → copy；右键无选中 → menu；中键/滚轮 → none | 已加: test/routes/message-mouse.test.ts，8 用例 |
| 新增（纯函数） | `revertConfirmMessage`：n=1 单数措辞、n>1 复数、stale 追加 7 天警告行、非 stale 无警告 | 已加: test/routes/message-mouse.test.ts（与决策器同文件） |
| 新增（渲染） | 菜单顺序 Copy < Fork < Revert（默认选中 Copy） | 已加: test/cli/tui/dialog-message.test.tsx "menu lists Copy first, not Revert" |
| 新增（渲染） | 选 Revert → 先出现 Confirm Revert 且未调用 revert；确认后 revert 才被调用（经真实 SDK client + stub fetch 断言 POST /session/{id}/revert） | 已加: "choosing Revert opens a confirm dialog and only reverts after confirm" |
| 新增（渲染） | Confirm 上选 Cancel → 不调用 revert | 已加: "canceling the confirm dialog leaves the session untouched" |
| 新增（渲染） | 确认文案含消息数与 `<leader>r`；超 7 天消息追加 snapshot 警告 | 已加: "confirm copy names the count..." + "stale messages add the snapshot warning..." |
| 新增（纯函数，第二轮） | `revertConfirmMessage` stale / 非 stale 均不含 `..` | 已加: "no doubled period between the recover hint and the stale line" |
| 新增（渲染，第二轮） | 活跃 revert 在 msg_3、选 msg_2 → 确认框显示 "2 messages"（非 "4"）；stale 场景帧不含 `..` | 已加: "an active revert hides the already-reverted tail from the count"；"stale messages..." 补 `not.toContain("..")` |
| 回归（渲染，第三轮） | 确认框首焦点在 Cancel：选中 Revert → 回车 → 再回车 → 不调用 revert、对话框关闭 | 已加: "a second return on the confirm dialog cancels instead of reverting" |
| 回归（渲染，第三轮） | 活跃 revert 边界消息的 Message Actions 菜单无 Revert 项 | 已加: "a message hidden by the active revert has no Revert action" |
| 回归（渲染，第三轮） | 时间线只列可见 user 消息，不含边界及其后的隐藏尾部 | 已加: "the timeline lists only messages not hidden by the active revert" |

**渲染测试实现备注**：真实事件经 `@opentui/solid` 的 `testRender` + `mockInput`（键盘驱动菜单）走真实 DialogSelect/DialogConfirm/keymap 链路；`createMockMouse` 对消息行的命中测试需要消息行渲染坐标（完整 app 级 harness），决策器的鼠标键语义已由纯函数层覆盖（button 来自同一个 `MouseEvent.button` 字段），故消息行的"左键不弹菜单"以决策器纯函数 + 右键分支渲染路径组合覆盖。revert 断言走真实 hey-api client（`SDKProvider` 注入 stub fetch），非直接 mock 组件依赖。

## 第七部分：代码更新清单（计划）

| 文件 | 函数 / 行号 | 改动概述 | 状态（修复后回填） |
|------|------------|---------|------------------|
| `packages/tui/src/routes/session/message-mouse.ts`（新） | `messageMouseAction` | 纯函数决策器 | 已加: commit 本条 |
| `packages/tui/src/routes/session/index.tsx` | `UserMessage` onMouseDown/onMouseUp → 第三轮改为路由级 `onMouseDown` + 行级 `onMouseUp` | 接 MouseEvent → 决策器三分支（copy 走 `Selection.copy`）；第二轮：`import * as Selection` 改为 `import { Selection }`（AGENTS.md 禁星号导入）；第三轮：copy-on-down 与 `rightPressCopied` 上移到 session 路由外层 box | 已改: commit 本条 + 第二轮 + 第三轮 |
| `packages/tui/src/routes/session/dialog-message.tsx` | options 数组 | 重排 Copy/Fork/Revert；Revert 加 DialogConfirm；新增 `revertConfirmMessage` + `revertedCount`（第一轮：含自身的 DB 删除集；第二轮：当前可见集，按活跃 revert 边界过滤）；第三轮：Revert `disabled: hiddenByRevert()`、`initialActive: "cancel"`、先捕获 msg、await revert + error toast、redo 键名来自 `useCommandShortcut` | 已改: commit 本条 + 第二轮 + 第三轮 |
| `packages/tui/src/routes/session/dialog-timeline.tsx` | options memo | 第三轮：按活跃 revert 边界过滤隐藏消息 | 已改: 第三轮 |
| `packages/tui/src/ui/dialog-confirm.tsx` | `DialogConfirm` / `DialogConfirm.show` | 第三轮：`initialActive` prop；`show` 改 options 对象 `{ label, initialActive }` | 已改: 第三轮 |
| `packages/tui/test/routes/message-mouse.test.ts`（新） | — | 纯函数用例（决策器 5 组 + 文案 3 态） | 已加: commit 本条 |
| `packages/tui/test/cli/tui/dialog-message.test.tsx`（新） | — | 渲染用例 5 个（顺序/确认门/取消/文案/stale 警告） | 已加: commit 本条 |

## 第八部分：文档更新清单（计划）

| 文档路径 | 要改什么 | 状态（修复后回填） |
|---------|---------|------------------|
| `docs/devlog/2026-10-28-tui-esc-exit-message-menu.md` | 三合一修复 devlog（含度量段） | 已加；第二轮追加「review 第二轮修订」节与度量 |
| 无契约文档涉及 — 菜单项集合未增减（仅排序 + 确认层），keybind/revert API/snapshot 保留期均未变更；7 天口径在 `SNAPSHOT_RETENTION_MS` 注释中引用 snapshot 的 `prune = "7.days"`（`packages/opencode/src/snapshot/index.ts:23`），不新增契约。 | — | — |

### 实施记录（回填）

- 渲染测试调试中确认的一个 harness 要点：`SDKProvider` 不传 `fetch` 时会用全局 fetch 发真实请求（floating promise 静默失败），stub 必须经 `SDKProvider` 的 `fetch` prop 注入，让组件走真实 hey-api client 路径。
- 时间线菜单（`dialog-timeline.tsx`）复用同一 `DialogMessage`，重排与确认层自动生效，无需单独改动（issue 方案第 4 条由构造满足）。

### Review 修复记录（PR #88 review，2026-10-29）

Review 提出三条，逐条核实后全部成立，修复如下：

1. **[P2] 确认框计数与实际删除不一致** — 原口径 `all.length - index - 1`（不含所选、含 assistant）两个都错。服务端 `SessionRevert`：无 partID 时边界落在所选 user 消息上（`revert.ts:58` 边界=lastUser=它自己），`cleanup` 的无 partID 分支用 `order >= 0`（`revert.ts:130`）把边界消息本身也删掉。修复：`revertedCount` 改为 `all.length - index`（含所选、含 assistant），文案改为 "N message(s) (starting with this one)"。补两条 reviewer 点名的渲染用例：单条 user 消息会话（断言 "1 message (starting with this one)"、非 "0 messages"）、多条消息选中间一条（断言含自身计数）。原注释 "matching what the revert banner reports" 删除——横幅以 user 轮次计数是既有独立行为（`index.tsx` revertRevertedMessages），与确认框的"实际删除数"语义不同，本次不动、不暗示对齐。
2. **[P2] copy-on-select 下右键复制后仍弹菜单** — 原判断"down 阶段 stopPropagation 使 copy 分支走不到"错误：`stopPropagation` 不影响后续 up 事件，up 到达时选区已被 down 的复制清空 → 走 menu 分支。修复：决策器增加 `consumedByCopy` 入参；消息行新增 `onMouseDown`——右键 down 且全局复制成功时置 `rightPressCopied`，对应 up 消费该标记返回 none。测试：纯函数用例 3 断言 + 既有语义不变。
3. **测试放宽分支** — `if (revertCalls.length === 0)` 是调试"同键双发"疑虑的遗留；事后证明双发是早期 harness 未注入 fetch stub 造成的假象（真实断言：第一次 Enter 后必须见 Confirm 且 calls=0，二次确认后才 =1）。删除两个放宽分支，连跑 3 轮全绿。

复查教训：fix 文档第四部分的交互推理（"down 的 stopPropagation 足以…"）当时没有用两事件链验证支撑；对事件对（down/up）的行为声明，测试必须覆盖完整事件序列，单事件单测发现不了这类缺口。

### 自审修订（PR #88 二次自审，2026-11-06）

按 reviewer 标准复扫 review 响应 commit，发现两处残留，修复如下：

1. **"interleaved" 用例的 fixture 没有真正的 interleaved** — 测试名声称 "count assistants from the selected message on"，fixture 却全是 `userMessage()`（helper 只能造 user）。它能抓 off-by-one，但抓不住"只数 user"的角色过滤回归——恰是计数 bug 的另一半形态；reviewer 点名的 "user/assistant 交错" 实质未交付。修复：新增 `assistantMessage` helper，用例改为 `[user, assistant, user(选中), assistant]`，断言 "2 messages"（选中 user + 其 assistant 回答），若计数退化成只数 user 会得到 "1" 而失败。
2. **down 阶段复制 handler 的注释机制失实** — 注释称这是 "copy-on-select enabled (Windows default)" 的补丁。实际机制更广：opentui renderer 在**任何**未 preventDefault 的 button-down 之后清空当前选区（`CliRenderer.processSingleMouseEvent`），所以 right **up** 到达时选区在所有平台都已不存在——(a) 决策器的 `selectionText` copy 分支在生产中不可达，标为防御性保留；(b) down 阶段复制在 Linux/macOS 上同样承重，若将来有人按旧注释"纠正"为加 flag 门控，非 Windows 的右键复制会退化成弹菜单。重写 `onMouseDown`/`onMouseUp` 注释与 `message-mouse.ts` docstring 说明真实机制。

教训补充：上一条教训（"交互声明要完整事件链验证"）同样适用于**注释与 docstring**——对机制的解释性文字（何时触发、哪个平台承重、哪个分支可达）也是行为声明，写之前同样要核到源码；否则注释会引导后来的维护者做出错误"修复"。

### Review 修复记录（第二轮，2026-12-02）

Maintainer 第二轮 review 提出两条 P2，核实后均成立：

1. **[P2] 确认框双句号** — `revertConfirmMessage` 的 `recover` 句自带句号，模板又拼了一个 `.`，stale 分支渲染成 `...before sending a new message..`。修复：模板改为 `${base} ${recover}${staleLine}`。补断言：纯函数用例（stale / 非 stale 均 `not.toContain("..")`）+ 渲染用例（stale 场景帧文本 `not.toContain("..")`）。
2. **[P2] 已有活跃 revert 时确认框删除计数偏大** — `sync.data.message` 是 `session.messages()` 全量拉的，**不过滤** reverted 消息（`MessageV2.page` 无 revert 过滤），已 revert 的尾部仍在 store 里。`revertedCount = all.length - index` 会把用户已接受为"已撤回"的隐藏消息重复计入：历史 `[u1,a1,u2,a2,u3,a3]`、活跃 revert 在 u3、再选 u2 → 旧口径显示 4，用户视角只多撤了 u2/a2 两条。修复：计数前按 `compareMessageToRevert(msg, session.revert) < 0` 过滤出可见集再数。渲染用例：活跃 revert 在 msg_3、选 msg_2 → 断言 "2 messages"、非 "4"。

口径决策记录（用户拍板，2026-12-02）：第一轮把口径从"之后的 user 数"改成"含自身的 DB 删除集"，理由是"必须匹配实际删除数"；第二轮按 maintainer 要求改成"当前可见集"，即**不再声称匹配 DB 删除集**——cleanup 确实会把已隐藏的尾部一并物理删除，但对话框叠在用户看到的会话之上，用户已接受那部分为撤回，再报大数会误导回滚范围。两种口径各有依据，以 maintainer 的为准。已知边角：选到恰好是活跃 revert 边界消息本身时（时间线仍能点到）显示 "1 message"，这是一次 no-op revert，无害，不特殊处理。代码注释同步改为说明可见集口径与原因。

### Review 修复记录（第三轮，2026-12-21）

Maintainer 第三轮 review 的 P1-3 / P1-5 / P1-6 与四条 P2，逐条核实后全部成立：

1. **[P1-3] Confirm Revert 默认聚焦 confirm，连按两次 Enter 直接撤回** — `DialogConfirm` 硬编码 `active: "confirm"`。修复：`DialogConfirmProps` 增 `initialActive?: "confirm" | "cancel"`（默认 `"confirm"`，旧调用方不变），`DialogConfirm.show` 改收 options 对象 `{ label?, initialActive? }`（原第四个位置参数 `label` 迁入，唯一调用方 `app.tsx` 升级提示同步改）；Confirm Revert 传 `initialActive: "cancel"`。效果：选中 Revert 按回车打开确认框后，再按一次回车落在 Cancel——不可逆撤回不再被手抖连按触发。
2. **[P2] `.then()` 里读已销毁 memo** — `DialogConfirm.show` 的 `dialog.replace` 先卸载 `DialogMessage` 再 resolve；`.then` 里读 `message()` 读的是已 dispose 的 memo。修复：`onSelect` 里先 `const msg = message()`，`.then` 调 `revert(dialog, msg)`；`revert` 签名改为 `(dialog, msg: Message)`。
3. **[P2] revert 调用不 await、不检查 error** — `void sdk.client.session.revert(...)`：忙会话 409 时服务端什么都没做，对话框却无条件把被撤回文本覆盖进输入框草稿。修复：`await` + `if (result.error)` 以 `toast.error` 报错（`"message" in error ? error.message : "Could not revert the session"`——`SessionRevertError` 是四种 tag 的联合，`BadRequest` 只有 `_tag`），不覆盖草稿。
4. **[P2] 硬编码 `<leader>r`** — 文案改为 `useCommandShortcut("session.redo")`（经 live keymap 读 `session.redo` 的注册 binding），`revertConfirmMessage` 入参增 `redo: string`，模板 `You can restore with ${redo} (or /redo)`。渲染 harness 相应注册 `session.redo` 层（否则 `getCommandBindings` 查不到、文案为空——探针帧实测 `restore with  (or /redo)`）。
5. **[P1-5] 时间线能点到隐藏消息并弹出 "0 messages" 确认** — `DialogTimeline` 列全量 user 消息（含活跃 revert 边界及其后的隐藏尾部），`revertedCount` 在可见集里找不到所选 → 0。修复两层：`DialogTimeline` 按 `compareMessageToRevert(msg, boundary) >= 0` 过滤；`DialogMessage` 对 `hiddenByRevert()` 的消息把 Revert 项 `disabled`（`DialogSelect` 的 `filtered` 会滤掉 `disabled === true` 的项）——后者覆盖时间线之外的入口（消息行右键）。第二轮文档里"边界消息显示 1 message、无害"的边角描述**作废**：实际是 0 messages（可见集口径），且现在已不会出现。
6. **[P2] 行外右键按下、行内松手同时触发复制与弹窗** — 原实现把 copy-on-down 挂在每个 `UserMessage` 行的 `onMouseDown`，只看得见**从本行开始**的按压；从行外/别行按下而在本行松开时，本行的 down 没发生、`rightPressCopied` 为 false，而外层的复制照跑（`copy` 分支在 up 侧还有一次），结果是既复制又弹菜单。修复：copy-on-down 与 `rightPressCopied` 搬到 session 路由外层 box 的 `onMouseDown`（看得见路由内每一次按压），`UserMessage` 只保留 `onMouseUp`；`message-mouse.ts` docstring 同步（"the session route's onMouseDown, which sees every press in the route"）。决策器纯函数语义不变，`message-mouse.test.ts` 不动。
7. **[P1-6] `dialog-message.test.tsx` 卫生** — 9 处 `import * as` 违反 AGENTS.md → 改为 `Promise.all` + 解构动态 import（`dialog-prompt.test.tsx` 同型）；`tmpdir()` 未释放 → `await using tmp = await tmpdir()`；`onMount(() => off)` → `onCleanup(off)`；L275/L279 两次 `Date.now()` 跨毫秒可让 msg_1/msg_2 顺序翻转 → 固定 `T0`。

第三轮补测试：`dialog-message.test.tsx` 新增 "a second return on the confirm dialog cancels instead of reverting"（falsify：去掉 `initialActive` 后该用例 RED）、"a message hidden by the active revert has no Revert action"（falsify：去掉 `disabled` 后 RED）、"the timeline lists only messages not hidden by the active revert"（falsify：去掉过滤后 RED）；既有 confirm 用例改为先 `ARROW_RIGHT` 再回车，cancel 用例改为 escape；"confirm copy names..." 断言 `restore with ctrl+x r (or /redo)`（默认 `<leader>` 解析为 ctrl+x）。

实施备注（第三轮）：

- **`DialogSelect` 的 `disabled` 是"过滤"不是"置灰"**：`filtered` memo 先 `filter((x) => x.disabled !== true)`，所以被 disabled 的 Revert 根本不出现在列表里——对"无意义动作"这是想要的（列表里只有 Copy/Fork），但也意味着不能用它做"可见但不可选"的 UI；后者需要别的方式。
- **hidden-message 渲染用例不要提交 Copy**：harness 的 `sync.data.part` 默认 `{}`，Copy 的 onSelect 对 `sync.data.part[msg.id].reduce` 直接 TypeError——这是 stub 没给 parts，不是产品缺陷；该用例只断言菜单内容与 `revertCalls` 为空。
- **P2 右键修复没有渲染级回归**：改动是把 handler 挂到另一层 box，`createMockMouse` 命中消息行需要 app 级 harness（见上文「渲染测试实现备注」）。决策器纯函数用例覆盖 `consumedByCopy` 语义，挂载点正确性靠 typecheck + 全量复跑；若后续要补渲染级回归，需要能驱动路由级 mouse down/up 事件的 harness。

实施备注（第二轮）：

- **渲染测试的 sync stub 缺 `session` 字段**：`revertedCount` 新读 `sync.session.get(...)`，而 `dialog-message.test.tsx` 的 stub 只有 `data.*`，13 个用例同时 TypeError。这是夹具形状问题（CLAUDE.md「helper 重构不动语义」同型），修法是给 stub 补 `session: { get: ... }`（顺便让活跃 revert 用例能注入边界），产品代码保持非可选链——`useSync()` 返回的 `session` 在真实上下文里恒存在，加 `?.` 只会把夹具缺口藏进产品代码。

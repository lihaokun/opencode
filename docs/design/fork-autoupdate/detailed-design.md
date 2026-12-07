# 细化设计 — fork 自动更新 / fork-1-release-autoupdate

> feature：`fork-autoupdate`；子计划：`fork-1-release-autoupdate`（issue #65）。上游：`docs/research/fork-autoupdate-research.md`（六决策已裁决）、`docs/design/fork-autoupdate/architecture.md`（复核通过，commit `5d0a028b4a`）。本细化不改架构确定的模块划分与接口。（2026-11-11 注：改名子计划最终定名 `fcode`，文中 `fmcode` 字样按 `fcode` 理解，见 fcode-rename 调研 §1.3a。）

## 1. 范围

覆盖函数/模块：

- `packages/opencode/src/installation/version-compare.ts`（新）— 解析器 + 比较器
- `packages/opencode/src/installation/index.ts` — `latest()` 双渠道、`upgrade()` 进程内替换、`UpgradeFailedError` 恢复、`UpgradeNotSupportedError` 删除
- `packages/opencode/src/cli/upgrade.ts` — 渠道判定 + 比较器守卫 + 资格门
- `packages/opencode/src/cli/cmd/upgrade.ts` — 手动命令接新升级（允许降级）
- `packages/opencode/src/util/archive.ts` — `extractZip` 改为 `-LiteralPath` + 引号转义 + stderr 透出（2026-12-04 修订；tar 路径为 `upgrade()` 内联命令，无 `extractTarGz`）
- `FORK_INSTALL.md` — 删"关闭自动更新"残留段（fmcode-1 已标作废，本子计划移除）

不涉及：`method()`、`getReleaseType`、事件 schema、httpapi handler（`global.upgrade` 走 `err.message`，无需改）、TUI 侧。

## 2. 与已有代码的复用点

- `Archive.extractZip`（`util/archive.ts`）：Windows PowerShell `Expand-Archive` / Unix `unzip`，**直接复用**（zip 仅 Windows 渠道需要）
- `Process.run`（`util/process.ts`，nothrow 形态）：tar 解压复用它（`tar -xzf`，Unix/macOS 均有系统 tar；Windows 不走 tar）
- `withTransientReadRetry` + `httpOk`（`installation/index.ts` 现有）：下载复用同一 HTTP 栈；**大文件下载需流式写盘**（`response.text` 会整载内存，实测资产 76MB 级资产不可接受——新增 `downloadToFile`，见 §5.4）
- `Bun.CryptoHasher`：sha256 计算
- `fs.rename` / `fs.rm`：替换与清理

## 3. 错误处理策略

- 错误模型：`UpgradeFailedError`（既有 tagged error）承载全部升级失败，`message` 为人类可读指引；删除 `UpgradeNotSupportedError`（fmcode-1 的 stub 类型）
- 分层：解析/比较（纯函数，die 不可达）；网络（失败 → UpgradeFailedError 或静默，见 §5.3/§5.4）；文件操作（失败 → UpgradeFailedError + 清理 staging）
- 自动入口（`cli/upgrade.ts`）外层 `catch(() => {})` 静默（现状不变）；手动入口把 `err.message` 展示给用户（现状不变）

## 4. 数据结构定义

见架构 §3（`ForkVersion`、`VersionComparison`）。模块私有，不导出类型；无新增跨模块共享类型。`ForkVersion` 的解析正则与比较律实现见 §5.1。

## 5. 模块细化

### 5.1 `installation/version-compare.ts`（新）

#### 5.1.1 `parseVersion(text: string): ForkVersion | undefined`

- **功能描述**：把 `v1.18.31-fmv2.1` / `1.18.31-fmv3-beta.17` / `1.18.31-fmv2` 解析为结构化版本；不匹配返回 `undefined`。
- **调用关系**：callers: `compareVersion`、`cli/upgrade.ts`（渠道判定）、§5.2 beta 渠道过滤；callees: 无（纯正则 + Number）。
- **实现思路**（推导连续）：
  1. `text.replace(/^v/, "")` 去前导 v
  2. 正则 `^v?(NUM)\.(NUM)\.(NUM)-fmv(NUM)(?:\.(NUM))?(?:-beta\.(NUM))?$`（`NUM = (0|[1-9][0-9]*)`）捕获基线三段、N、M（可选）、k（可选）；**锚定首尾**（`^...$`）——`1.18.31-fmv3-pr59.2`、`1.18.31`、`01.18.31-fmv2` / `1.18.31-fmv02` / `-beta.01`（任何段的前导零）等一律不匹配（2026-12-04 评审 P1-10：全段禁前导零，与 `fork-release.yml`、`fm-install.py` 三处文法逐字符一致）
  3. 各捕获段转 Number；M 缺省 0；k 缺省 0
  4. `channel = k 存在 ? "beta" : "stable"`（`-beta.0` 是 beta；2026-12-04 修订，原稿写 `k > 0`，被第一轮评审的 `-beta.0` 用例证伪）
  5. 返回 `{ baseline: {major, minor, patch}, generation: N, ordinal: M, channel, betaNumber: k }`
- **分支覆盖**：完整匹配 / M 省略 / M+k 都省略 / 仅 k / 前导 v / 非 fork 版本（undefined）/ 任何段前导零（undefined）/ 多余后缀（undefined）。八类输入覆盖于测试。
- **退出覆盖**：唯一返回点，无错误路径（正则不匹配即 undefined）。
- **callee 契约**：`String.replace`（首现替换）、`Number`（非法串 NaN——被正则 `\d+` 保证不出现）。
- **循环刻画**：无循环。
- **显式假设链**：文法与 `fork-release.yml:82` 的发布校验正则同源（实现时逐字对照该处，评审项）；AGENTS.md 声明 M/k 无前导零 ⇒ 正则排除前导零（`\d+` 不够，需 `(?:0|[1-9]\d*)`——**评审项：fork-release 校验是否同样拒绝前导零，若拒绝则本正则对齐，若接受则放宽**）。
- **正确性论证**：
  - 前置: 输入为字符串
  - 论证: 正则全匹配 ⇒ 各段为无符号整数十进制 ⇒ Number 转换无损（数值 < 2^53，版本段不越界）；首尾锚定 ⇒ 无歧义截断；channel 由文法判定（`-beta.<k>` 段存在即 beta，与 k 的数值无关——`-beta.0` 是 beta）⇒ 不变量 `channel == "beta" ⇔ 文法含 -beta.<k> 段` 成立（原稿写 `k>0` 判定，被 `-beta.0` 用例证伪，2026-12-04 修订）
  - 后置: 架构 §3 ForkVersion 不变量成立，或 undefined
  - 副作用论证: 纯函数，无副作用

#### 5.1.2 `compareVersion(a: ForkVersion, b: ForkVersion): -1 | 0 | 1`

- **功能描述**：架构 §3 比较律的逐级实现。
- **实现思路**：
  1. `cmpNum = (x, y) => x < y ? -1 : x > y ? 1 : 0`
  2. 依序比较：baseline.major → minor → patch → generation → ordinal → stableFlag（stable=1 > beta=0）→ betaNumber；每级 `cmpNum` 结果非 0 即返回
  3. 全部相等 → 0
- **分支覆盖**：每一级的 <、=、> 三态 + 全相等——由随机测试性质覆盖（见 §6）。
- **正确性论证**：
  - 前置: 两参均为 `parseVersion` 产物（非 undefined——调用方守卫）
  - 论证: 每级比较函数是全序；有限级字典序合成仍是全序（反对称、传递、完全性）⇒ 返回值满足三态契约。具体反例回归：`fmv2.2-beta.1 < fmv2.2`（前五级相等，正式性级分出）、`fmv9 < fmv10`（generation 数值级）、`fmv2 < fmv2.1`（ordinal 级）、`fmv2.1-beta.3 < fmv2.1-beta.4`（betaNumber 级）
  - 后置: 三态契约成立
  - 副作用论证: 纯函数

### 5.2 `installation/index.ts` — `latest(channel)`

- **功能描述**：双渠道最新版本号（不带 v 前缀）。
- **签名**：`latest(channel: "stable" | "beta") -> Effect<string>`（**替换**现有 `latest(method?)` 的参数语义。调用点核实：cli/upgrade.ts、cli/cmd/upgrade.ts、`info()` 内部（server httpapi `InstallationInfo.latest` 字段——**取 `"stable"`**，管理面展示的"最新版"应为正式渠道）。
- **实现思路**：
  1. stable：`GET /repos/lihaokun/opencode/releases/latest` → `tag_name` 去 v（现有实现逻辑，仅换 channel 参数语义）
  2. beta：`GET /repos/lihaokun/opencode/releases?per_page=100` → 逐条 `parseVersion(tag_name)`，取 `channel === "beta"` 的条目（**文法过滤是真正的门**——`-beta.k` 后缀即在 beta 渠道；`prerelease === true` 字段作辅助过滤，但注明 fork-release.yml 仅在后期的 release create 才加 `--prerelease`，历史条目可能缺该标记，故文法判定优先）→ `compareVersion` 归约取最大 → 去 v 返回
  3. beta 空集（过滤后无元素）→ `UpgradeFailedError("no beta release found")`（2026-12-04 修订：原稿写 orDie，实现一直是 typed failure）。列表过滤 `draft === false`（2026-12-04，评审 P2-3：误建的 draft 不该被当成最新 beta）；**不翻页**——仓库当前 9 个 release，`per_page=100` 单页覆盖，引入条件：release 总数 ≥ 80 时加 `page=` 循环。三个 GitHub 请求共用 `Effect.timeout("30s")`——只覆盖到响应头（`HttpClient.transform` 包的是 `execute`），资产 body 另有 60s **空闲**超时（`Stream.timeoutOrElse`，每个 chunk 之间；慢而持续的下载不受限，停滞的连接会被打断并释放升级锁；2026-12-04 独立审查 L8）。
- **分支覆盖**：stable 端点 / beta 端点非空 / beta 过滤后空（typed failure）/ draft 条目被过滤 / 超时（typed failure）/ API 非 200（httpOk 抛 → 调用方处理）。
- **正确性论证**：
  - 前置: H1/H5（资产与列表假设）
  - 论证: beta 路径取比较器最大 ⇒ created_at 序不影响结果（决策 2）；`/releases/latest` 端点语义排除 pre-release ⇒ stable 结果必为 stable（决策 3）；去 v 与 parseVersion 接受前导 v 对称
  - 副作用论证: 网络读 + 无写

### 5.3 `installation/index.ts` — `upgrade(method, target)`（进程内替换）

- **功能描述**：架构 §2 步骤 1-6 的实现，替换 stub。
- **实现思路**（推导连续，含全部分支与退出）：
  1. **守卫**：`method !== "curl"` → `UpgradeFailedError`（"local builds cannot self-upgrade"）。退出
  2. **定位**：`binDir = dirname(process.execPath)`；`target` 经 `parseVersion` 取 `ver`（**undefined → UpgradeFailedError**——手动入口传不可解析 target 在调用方已挡，此处防御）
  3. **资产名**：`asset = fmcode-${platform}-${arch}${platform === "win32" ? ".zip" : ".tar.gz"}`（platform 映射 darwin/linux/win32 × arm64/x64，与 fork-release 矩阵一致）
  4. **URL**：`https://github.com/lihaokun/opencode/releases/download/v${target}/${asset}` 与 `.../sha256sums.txt`（release 资产 URL 形态，fork-release 上传路径核实）
  4b. **互斥与 staging 目录**（2026-12-04 评审修订，P1-6 / D-3）：整个「mkdir → 替换」临界区包在 `Flock.effect("upgrade:<binDir>")`（仓内 `core/src/util/flock.ts`，mkdir 型跨进程锁 + 心跳过期 60s）内，等待上限 60s → `UpgradeFailedError("another upgrade is in progress")`；staging 用 `fs.mkdtemp(<binDir>/.staging-)`（每次升级独立目录）。动机：多窗口 TUI 的启动自动更新、自动 + 手动 `upgrade`、自动 + `POST /global/upgrade` 会并发指向同一版本，固定目录名会让两个进程互相覆写下载/解压产物、一方 `cleanup` 删掉另一方正在 rename 的文件；强杀残留的脏目录也会被静默复用。锁消除重复替换与 Windows `.old` 交错，mkdtemp 消除共享与残留复用——两者互补。旧命名的 `.staging-<ver>` 残留**不顺手清理**（不是本次创建的，不知是否有人在使用）。
  5. **下载资产**：`downloadToFile(url, stagingZip)`（§5.4）返回 `{ bytes, sha256 }`——失败 → 清理 → `UpgradeFailedError`。退出
  6. **下载 sha256sums.txt**（文本，`response.text` 可，文件小）：解析 `<hex>␣␣<filename>` 行（H4），取 `asset` 行的 hex——**行不存在 → UpgradeFailedError**（资产与校验文件不同代的防御）
  7. **校验**：用步骤 5 在下载流上增量算出的 sha256（`Bun.CryptoHasher("sha256")` 每个 chunk `update`）与 hex 比对——**不符 → 清理 → UpgradeFailedError("checksum mismatch")**（I_3：此时尚未解压、未触碰现役文件）。2026-12-04 修订：原实现下载后再 `arrayBuffer()` 整包二次读取算摘要（实测资产 76 MB：多一次堆分配 + 一次磁盘读），现改为流式摘要，不再二次读取；其正确性前提「摘要输入 = 落盘字节」由 §5.4 的写盘三通道保证（任何写丢失都是 typed failure 而非静默）。
  8. **解压**：`Archive.extractZip`（win，`-LiteralPath` + `'`→`''` 转义 + 非零退出透出 stderr，2026-12-04 评审 P1-8b）/ `tar -xzf`（§5.5）到 4b 创建的 staging 目录——失败 → 清理 → UpgradeFailedError
  9. **就位检查**：staging 内**恰好一个**顶层目录（多个 → 报错列出内容，不猜；2026-12-04 评审 P2-3），其 `bin/` 含 `fmcode`（win: `fmcode.exe`）与 `rg`——**缺 → 清理 → UpgradeFailedError**（解压成功但内容异常）
  10. **替换**：staging `bin/` 内**全部文件**（`bin/fmcode`、`bin/rg`，含未来新增捆绑——无白名单，决策 5；**不含** `package.json`——2026-12-04 修订 D-8：它是 npm 平台约束元数据、运行时无读点、面向已删除的 npm 渠道，安装器也不放它）逐个 `fs.rename` 到 `binDir` 对应位置；**Windows 对 fmcode 可执行文件**：先 `rename(binDir/fmcode.exe → binDir/fmcode.exe.old)` 再 rename 新文件；顺序先 fmcode 后 rg 后其余（决策 5）。
      - **Windows 主二进制回滚**（2026-12-04 评审修订 P1-8a / D-4）：park 成功后新 `fmcode.exe` 的 rename 失败 → `attempt(rename(.old → fmcode.exe))` 恢复旧文件，再报 `replacement failed`；回滚也失败时文案追加「旧版本保留为 fmcode.exe.old」。
      - **启动自愈**：park 之前若 `binDir/fmcode.exe` **不存在**而 `.old` 存在（上次回滚也失败），先 `rename(.old → fmcode.exe)` 恢复再走正常流程；`rm(.old)` 改为**仅当 `fmcode.exe` 存在时**执行（live 缺失时 `.old` 是备份不是残留——原实现重跑会删掉唯一的旧二进制，之后 park 报误导性的「another fcode running」）。
      - 其余 rename（rg 等）失败 → **中止但不清除已替换文件**（失败点之后的步骤未执行；已 rename 的文件保留——回滚已改名者无法恢复被覆盖前的状态一致性，如实保留 + 报错，见论证）。此边界保持不回滚：POSIX 上自愈 = 重跑；Windows 上主二进制已由上一条保证
  11. **清理**：staging 目录由 `Effect.ensuring(cleanup)` 兜底——所有退出（含下载失败、sums 404、解压失败、rename 失败）都删除本次的 mkdtemp 目录，`cleanup` 本身走 `attempt`（`Effect.promise → Effect.exit → Effect.asVoid`；2026-12-04 修订：原文写 `Effect.ignore`，它不吞 defect）。Windows 的 `.old` **不在本次升级末尾删除**（2026-12-01 评审修订，P1-1）：运行中的进程映像就是被改名的那个文件，进程退出前删不掉，原稿的末尾 `rm` 接 `orDie` 会让每次真实 Windows 升级在替换完成后以 defect 失败。改为**下一次** Windows 升级开头先 ignore-删上一次遗留的 `.old`（此时持有它的进程已退出），删不掉就忽略，随后 `rename(live → .old)` 若因残留失败会报错。
  12. 返回 void
- **分支覆盖**：守卫 2 路 / target 不可解析 / 锁等待超时 / staging 创建失败 / 下载失败（含写盘失败三通道）/ 校验行缺失 / 校验不符 / 解压失败 / 顶层目录非唯一 / 就位缺文件 / rename 失败（Unix）/ Windows park 失败 / Windows 主二进制 rename 失败→回滚 / 全成功——十五路。
- **退出覆盖**：仅两条正常退出（成功 void；各失败 UpgradeFailedError）；无异常逃逸——**前提是 fs 步骤走 `Effect.tryPromise`**（2026-12-01 评审修订：`Effect.promise` 里 promise 拒绝是 defect，`Effect.mapError` 看不到，原实现的所有 typed fs 错误对真实拒绝不可达；尽力而为的步骤用 `attempt`（`Effect.promise → Effect.exit → Effect.asVoid`），`Effect.ignore` 同样不吞 defect）。**部分替换失败是唯一"现役目录被部分更新"的退出**——I_2 在此边界收窄为"fmcode 可执行文件本身无中间态"，见论证。
- **callee 契约**：`Flock.effect`（mkdir 原子创建 + 心跳续约 + 持有者死亡 60s 后过期；超时抛 typed error）；`fs.mkdtemp`（原子创建唯一目录）；`fs.rename`（同目录原子；跨设备 EXDEV——staging 与目标同在 binDir 下，同文件系统，不可达）；`fs.rm`（recursive force）；`CryptoHasher`（增量 update）；`downloadToFile`（§5.4）。
- **显式假设链**：步骤 4 依赖 fork-release 资产 URL 形态（H1）；步骤 6 依赖 H4 条目格式；步骤 9 依赖资产布局（实测 `bin/fmcode`+`bin/rg`+`package.json`）；步骤 10 依赖 H2 可写。
- **正确性论证**：
  - 前置: H1-H5；method == "curl"
  - 论证:
    - **根因消除**：替换源 = fork release 资产（自产），校验 = 同 release 的 sha256sums（fork-release workflow 生成），链条闭环于本 fork 发版基础设施 ⇒ 不存在"外部脚本装官方版"的通道
    - **I_3**：步骤 7 在解压（8）/移动（10）之前，失败即退出且仅清理 staging ⇒ 现役文件零接触
    - **I_2**：fmcode 可执行文件的替换是单次 `rename`（POSIX 原子）/ Windows 先 `.old` 后放新——任一时刻磁盘上的 fmcode 要么旧要么新；Windows 上「park 成功、新文件放不进」的窗口由**一回滚**收口（回滚也失败时磁盘上只有 `.old`，文案告知；下次升级的启动自愈恢复）。**并发**：同 binDir 的升级由 Flock 串行化，staging 由 mkdtemp 隔离——两个进程不会同时 rename 到现役路径。**边界如实声明**：步骤 10 中 rg/package.json 的 rename 失败时 fmcode 已是新文件而捆绑件未更新（G5 破坏的极窄窗口，概率 = rename 失败率，后果 = 新 fmcode 配旧 rg，自愈 = 重跑升级）；不为这个窗口做回滚——回滚本身（反向 rename）同样是可失败的，复杂度不成比例。此边界写入 FORK_INSTALL 升级说明（"升级失败请重跑一次"）
    - **自动/手动同一实现**：upgrade 不比较版本（决策 8）——比较守卫在自动调用方（§5.6）
  - 后置: 成功 ⇒ binDir 内 fmcode/rg 均为 target 版本（`package.json` 不再搬入）；失败（除 POSIX 部分替换）⇒ 现役文件不变
  - 副作用论证: 写 = staging 目录、binDir 下被替换文件、Windows `.old`；网络 = 两个下载；无其他

### 5.4 `downloadToFile(url, dest)`（installation/index.ts 内部 helper）

- **实现思路**（2026-12-04 评审修订 P1-7 / D-7）：`httpOk.execute(request)` → `response.stream` 逐块 `Stream.mapEffect(chunk => Effect.tryPromise(() => writer.write(chunk)))`——**await 每次写**（`FileSink.write` 在写 pending 时返回 Promise，`void` 掉会丢拒绝且无背压；实测 `/dev/full` 上原实现 `drained` 成功、`end()` 返回 0、4 次 unhandledRejection），同时 `hasher.update(chunk)`；返回 `{ bytes, sha256 }`。三处错误各有通道：`writer()` 同步抛 → `Effect.try` → `cannot open`；`write` 拒绝 → typed failure → 流失败 → **不调 `end()`**、删半截文件；`end()` 只在流成功后调用、失败独立报 `cannot close`（原实现先 `end()` 再看流结果，end 报错会掩盖真实网络错误）。`bytes` 计落盘字节，`=== 0` 守卫有效。**不做** Content-Length 进度（无 UI 需求）。
- **分支覆盖**：成功 / 请求失败 / `writer()` 同步抛 / 某次 `write` 拒绝（流中断：不 end、删 partial）/ `end()` 失败 / 流成功但 0 字节。
- **正确性论证**：流式写 ⇒ 内存占用 O(chunk)，76MB 级资产不整载；每次写被 await ⇒ 流结果 = 落盘结果，流式摘要的输入即落盘字节；partial 清理 ⇒ staging 目录不残留半截文件误入步骤 7。
- **副作用论证**: 写 dest 一个文件。

### 5.5 解压（`installation/index.ts` 内联 `tar -xzf` + `util/archive.ts` 的 `extractZip`）

- **实现思路**（2026-12-04 修订：原稿写新增 `extractTarGz`，实现一直是 `upgrade()` 内联 `Process.run(["tar", "-xzf", …], { nothrow: true })`；Windows 走 `Archive.extractZip`）。`extractZip` 的 PowerShell 命令改用 `-LiteralPath` + 路径 `'`→`''` 转义 + 优先 `pwsh.exe` + 非零退出透出 stderr（与 `core/src/ripgrep/binary.ts:64` 同形；原 `-Path` 会把用户目录里的 `[`/`]` 当通配符、`'` 截断命令——评审 P1-8b）。
- **正确性论证**：trivial（单命令包装；失败码由调用方转 UpgradeFailedError）。

### 5.6 `cli/upgrade.ts` — 自动入口

- **实现思路**：
  1. autoupdate 关闭（`false` 或 Flag）→ return（现状不变）
  2. `current = parseVersion(InstallationVersion)` → **undefined → return**（本地/PR 构建不检查，issue 表第 3 行）
  3. `latest = await Installation.latest(current.channel).catch(() => undefined)` → undefined return（静默，H3）
  4. `parsed = parseVersion(latest)` → undefined return（发布异常防御）
  5. `compareVersion(parsed, current) <= 0` → return（**I_1/I_5：不降级、不重装**）
  6. `kind = getReleaseType(InstallationVersion, latest)`（基线域）；`config.autoupdate !== "notify" && kind === "patch"` 不成立 → 发 `UpdateAvailable` 事件 → return（2026-12-01 评审修订 P1-6：`autoupdate` 在 schema 中可选，未配置时沿用上游语义**自动装** patch；原稿 `=== true` 让未配置退化为仅提示，与 FORK_INSTALL/调研矛盾）
  7. 资格成立 → `method === "curl"` 才执行 `Installation.upgrade`（`"unknown"` 是 truthy，原 `if (!method)` 拦不住它，会把 unknown 传进 upgrade 再静默吞掉——评审 P2-6b），否则走通知；成功发 `Updated` 事件，失败静默（下次启动重试）
- **分支覆盖**：关闭 / 不可解析 / 网络失败 / 相等 / 降级 / 基线 major / 基线 minor / notify 且 patch / 自动且 patch 全链。
- **正确性论证**：
  - 前置: 决策 1/8；I_1
  - 论证: 渠道由 `current.channel` 唯一决定（I_4）⇒ G1；步骤 5 守卫 ⇒ 自动路径替换仅在严格更新时发生（G2）；步骤 6 资格门合并了"只提示"的全部情形（基线变化、notify、非 true）
  - 后置: 自动路径下无降级、无跨渠道、失败静默
  - 副作用论证: 事件发送 + 条件性 upgrade；无其他

### 5.7 `cli/cmd/upgrade.ts` — 手动入口

- **实现思路**：现状流程保留（latest 取当前渠道、显示 From→To），改动两点：
  1. **不做比较守卫**（决策 8）：`target` 显式给出时直接 `upgrade(method, target)`——允许降级/跨渠道；`parseVersion` 校验 target，undefined → 报错"unknown version format"
  2. 无 target 时行为 = 取当前渠道 latest + 显示（无资格门，升级动作照常执行——手动语义：用户敲了命令就是要装）；**已是最新判定用 `compareVersion(parsed, current) <= 0` 且仅当 `current` 可解析**（评审 P2-3：`parseVersion(x) ?? parsed` 会让本地构建的版本与自身比较相等而拒绝一切升级）
- **正确性论证**：手动显式指令优先；`parseVersion` 挡住乱串；stub→实装后此命令自动获得真升级（不改调用形状）。

### 5.8 清理

- `UpgradeNotSupportedError` 类删除；`installation.test.ts` 的 stub 用例（2 个）替换为 §6 的实装测试；httpapi-global.test 的 stub mock 改回真实 upgrade mock（升级成功 200 / 失败 500 两用例——2026-12-04 修订：第一轮只落了 500 用例，200 用例本轮补回，并断言带 `v` 的 target 被 handler strip 后成功）。
- `Installation.info()` 与 `Info` 类型删除（2026-12-04，D-10：全仓无消费者、上游遗留死接口；恢复条件：需要 `/global/info` 类端点时从上游形状恢复并补错误通道）；`isLocal/isPreview/userAgent/USER_AGENT`、`ChildProcess`/`AppProcess` 导入与依赖同性质删除。
- `FORK_INSTALL.md` 删除 fmcode-1 标记作废的"关闭自动更新"段（原文已带删除线）。

## 6. 测试计划

- **单元（比较器，纯函数，重点覆盖）**：
  - 定向回归：issue 两个 semver 反例（`fmv2.2-beta.1 < fmv2.2`、`fmv9 < fmv10`）+ `fmv2 < fmv2.1` + 同 beta 号序 + 跨基线（1.18 < 1.19）
  - parseVersion 输入九类（§5.1.1 分支覆盖表），前导零、pr 后缀、缺 fmv 等负例 → undefined
  - **随机测试（fast-check 或手写种子循环）**：生成随机 ForkVersion 元组，验证性质——反对称（cmp(a,b) = -cmp(b,a)）、传递（cmp(a,b) 与 cmp(b,c) 一致 ⇒ cmp(a,c) 一致）、全序完全性（cmp 三态之一恒真）、正式性（stable(a) ∧ beta(b) ∧ 前四级相等 ⇒ cmp(a,b)=1）
- **单元（latest）**：mock HTTP——stable 走 `/releases/latest`；beta 按**文法**过滤（含一条 `prerelease=false` 但 tag 带 `-beta.k` 的历史形态条目，验证不被字段误杀）后取比较器最大（列表乱序放置验证不依赖排序）；beta 空集行为
- **单元（upgrade，文件层，tmpdir 真实 fs + mock HTTP/下载）**：校验不符 → 现役文件字节不变（I_3 回归）；解压内容缺 fmcode → 失败；全流程成功 → 三文件内容替换 + staging 清理；Windows 路径（win32 分支在 CI 无 runner 时记录未测面）
- **回归**：installation 全套、httpapi-global（mock 恢复真升级语义）、cli 套件、config 套件（Global.Path 面）
- **E2E（真实构建二进制 + 隔离 XDG）**：
  - ~~起本地假 GitHub，通过环境变量把 API 基址指向本地~~ **2026-12-04 修订（D-5）**：运行时 env seam `FCODE_GITHUB_API/DOWNLOAD` 已删除——它在发布二进制里无条件生效且资产与 `sha256sums.txt` 同源，校验和对重定向 host 零防护；且全仓无任何测试消费它（单测经 `HttpClient` layer 注入）。真实二进制 E2E 的引入条件：**构建期 define**（`bun build --define`），只在测试构建中注入
  - 全链：旧版二进制 + 假 release 新版 → 自动路径发 Updated 事件、文件替换、重启 `fmcode --version` 显示新版
  - 负例：假 release sha256 故意错 → 现役二进制字节不变
  - 手动：`fmcode upgrade <旧版>` → 降级成功（决策 8 的 E2E 证据）
- **边际**：`binDir` 只读（chmod 555）→ UpgradeFailedError 且原样；磁盘满（跳过——无法可靠模拟，记录）

## 7. 完整性自检 checklist

- [x] 所有函数实现思路推导连续（5.3 十二步含全部分支与退出；5.6 七步）
- [x] 所有分支已覆盖（§5.3 十五路退出、§5.6 九路、§5.1 八类输入）
- [x] 所有退出点已刻画（§5.3 仅成功 void / UpgradeFailedError 两类；部分替换失败边界显式声明）
- [x] 所有 callee 调用显式引用其 pre/post（Flock、mkdtemp、rename 原子性/EXDEV、fs.rm、CryptoHasher、downloadToFile、extractZip/tar）
- [x] 所有循环有终止性论证（比较器逐级有限；beta 归约有限列表；下载流有限文件）
- [x] 所有上游事实显式列出（H1-H5 + 资产布局实测 + sha256sums 格式实测 + E2E 的 API 基址注入 seam）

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

`method()`、事件 schema 和 TUI 调用方式保持不变。`getReleaseType(ForkVersion, ForkVersion)` 接收两个解析后的版本。`POST /global/upgrade` 的输入校验见 §5.8。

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

`installation/version-compare.ts` 导出 `ForkVersion`，供比较器和 `getReleaseType` 共用。比较结果为 `-1 | 0 | 1`。解析规则见 §5.1。

## 5. 模块细化

### 5.1 `installation/version-compare.ts`（新）

#### 5.1.1 `parseVersion(text: string): ForkVersion | undefined`

- **功能描述**：把 `v1.18.31-fmv2.1` / `1.18.31-fmv3-beta.17` / `1.18.31-fmv2` 解析为结构化版本；不匹配返回 `undefined`。
- 发布查询、自动和手动升级入口、`upgrade` 及 HTTP 输入校验都调用 `parseVersion`。
- **实现思路**（推导连续）：
  1. 传入原始字符串。解析器用 `text.replace(/^v/, "")` 去掉至多一个前导 v。
  2. 正则 `^(NUM)\.(NUM)\.(NUM)-fmv(NUM)(?:\.(NUM))?(?:-beta\.(NUM))?$` 捕获基线三段、N、可选的 M 和 k。`NUM = (0|[1-9][0-9]*)`，因此任何段的前导零、重复的 v、空格和额外后缀都会被拒绝。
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
- `latest(channel: "stable" | "beta") -> Effect<string, UpgradeFailedError>` 由自动更新入口和未指定目标的手动命令调用。
- **实现思路**：
  1. 稳定版查询 `GET /repos/lihaokun/opencode/releases/latest`。先校验 `parseVersion(tag_name)` 和 `channel === "stable"`，再去掉前导 v。无效标签或 beta 标签返回 `UpgradeFailedError`。
  2. beta 查询 `GET /repos/lihaokun/opencode/releases?per_page=100`。排除草稿，按标签文法筛选 beta，由 `compareVersion` 取最大版本。历史条目的 `prerelease` 标志可能为 false，因此只解码该字段。
  3. 没有 beta 时返回 `UpgradeFailedError("no beta release found")`。目前只读第一页，发布数达到 80 时需加入分页（D-9）。响应头和发布元数据正文各有 30 秒超时，超时转为 `UpgradeFailedError`。
- **分支覆盖**：stable 端点 / beta 端点非空 / beta 过滤后空（typed failure）/ draft 条目被过滤 / 超时（typed failure）/ API 非 200（httpOk 抛 → 调用方处理）。
- **正确性论证**：
  - 前置: H1/H5（资产与列表假设）
  - beta 版本排序与发布时间无关。稳定版响应也经过文法检查，可拦截未标成预发布的 beta。
  - 副作用论证: 网络读 + 无写

### 5.3 `installation/index.ts` — `upgrade(method, target)`（进程内替换）

- 对应架构 §2 的升级步骤 1–7。
- **实现思路**（推导连续，含全部分支与退出）：
  1. **守卫**：`method !== "curl"` → `UpgradeFailedError`（"local builds cannot self-upgrade"）。退出
  2. 用 `parseVersion(raw)` 校验原始输入。通过后再去掉单个前导 v 构建下载地址，安装目录为 `dirname(process.execPath)`。
  3. 资产名为 `fcode-<platform>-<arch>` 加扩展名。平台为 darwin、linux 或 windows，Windows 使用 `.zip`，其余使用 `.tar.gz`。
  4. **URL**：`https://github.com/lihaokun/opencode/releases/download/v${target}/${asset}` 与 `.../sha256sums.txt`（release 资产 URL 形态，fork-release 上传路径核实）
  4b. **下载前先加锁**。`Flock.effect` 以 `upgrade:<binDir>` 为键，路径经 `path.resolve` 规范化，Windows 和 macOS 还转为小写。最多等待 60 秒。持锁后用 `fs.mkdtemp` 在安装目录中创建独立的 `.staging-` 目录，直到替换和清理结束才释放锁。旧的临时目录不会被重用或删除。
  5. **下载资产**：`downloadToFile(url, stagingZip)`（§5.4）返回 `{ bytes, sha256 }`——失败 → 清理 → `UpgradeFailedError`。退出
  6. 读取同一 release 的 `sha256sums.txt`。`response.text` 限时 30 秒，超时、缺少匹配行或出现重复行均返回 `UpgradeFailedError`。
  7. **校验**：用步骤 5 在下载流上增量算出的 sha256（`Bun.CryptoHasher("sha256")` 每个 chunk `update`）与 hex 比对——**不符 → 清理 → UpgradeFailedError("checksum mismatch")**（I_3：此时尚未解压、未触碰现役文件）。2026-12-04 修订：原实现下载后再 `arrayBuffer()` 整包二次读取算摘要（实测资产 76 MB：多一次堆分配 + 一次磁盘读），现改为流式摘要，不再二次读取；其正确性前提「摘要输入 = 落盘字节」由 §5.4 的写盘三通道保证（任何写丢失都是 typed failure 而非静默）。
  8. **解压**：`Archive.extractZip`（win，`-LiteralPath` + `'`→`''` 转义 + 非零退出透出 stderr，2026-12-04 评审 P1-8b）/ `tar -xzf`（§5.5）到 4b 创建的 staging 目录——失败 → 清理 → UpgradeFailedError
  9. **就位检查**：staging 内**恰好一个**顶层目录（多个 → 报错列出内容，不猜；2026-12-04 评审 P2-3），其 `bin/` 含 `fmcode`（win: `fmcode.exe`）与 `rg`——**缺 → 清理 → UpgradeFailedError**（解压成功但内容异常）
  10. **替换**。仅将解压出的 `bin/` 内文件逐个 `rename` 到安装目录。先替换 `fcode`，再替换 `rg` 等捆绑文件。包根目录的 npm 元数据 `package.json` 留在 staging。
      - Windows 先将 `fcode.exe` 改名为 `fcode.exe.old`，再放入新文件。两个操作在不可中断区内进行，替换失败时恢复旧文件。`Effect.onInterrupt` 在现役文件缺失时尝试恢复。恢复失败时保留 `.old`。
      - **启动自愈**：park 之前若 `binDir/fmcode.exe` **不存在**而 `.old` 存在（上次回滚也失败），先 `rename(.old → fmcode.exe)` 恢复再走正常流程；`rm(.old)` 改为**仅当 `fmcode.exe` 存在时**执行（live 缺失时 `.old` 是备份不是残留——原实现重跑会删掉唯一的旧二进制，之后 park 报误导性的「another fcode running」）。
      - 其余 rename（rg 等）失败 → **中止但不清除已替换文件**（失败点之后的步骤未执行；已 rename 的文件保留——回滚已改名者无法恢复被覆盖前的状态一致性，如实保留 + 报错，见论证）。此边界保持不回滚：POSIX 上自愈 = 重跑；Windows 上主二进制已由上一条保证
  11. `Effect.acquireRelease` 在作用域退出时清理本次 staging 目录，包括下载、解压和替换失败及纤程中断。删除操作为尽力而为。Windows 的 `.old` 留至下一次升级，在确认现役程序存在后再尝试删除。
  12. 返回 void
- **分支覆盖**：守卫 2 路 / target 不可解析 / 锁等待超时 / staging 创建失败 / 下载失败（含写盘失败三通道）/ 校验行缺失 / 校验不符 / 解压失败 / 顶层目录非唯一 / 就位缺文件 / rename 失败（Unix）/ Windows park 失败 / Windows 主二进制 rename 失败→回滚 / 全成功——十五路。
- **退出覆盖**：仅两条正常退出（成功 void；各失败 UpgradeFailedError）；无异常逃逸——**前提是 fs 步骤走 `Effect.tryPromise`**（2026-12-01 评审修订：`Effect.promise` 里 promise 拒绝是 defect，`Effect.mapError` 看不到，原实现的所有 typed fs 错误对真实拒绝不可达；尽力而为的步骤用 `attempt`（`Effect.promise → Effect.exit → Effect.asVoid`），`Effect.ignore` 同样不吞 defect）。**部分替换失败是唯一"现役目录被部分更新"的退出**——I_2 在此边界收窄为"fmcode 可执行文件本身无中间态"，见论证。
- `Flock.effect` 通过原子创建目录和心跳续约实现互斥。`upgrade` 检查其退出结果并将获取锁失败转为 `UpgradeFailedError`。staging 与安装目录位于同一文件系统，`rename` 无需跨设备。
- **显式假设链**：步骤 4 依赖 fork-release 资产 URL 形态（H1）；步骤 6 依赖 H4 条目格式；步骤 9 依赖资产布局（要求 `bin/fcode` 和 `bin/rg`）；步骤 10 依赖 H2 可写。
- **正确性论证**：
  - 前置: H1-H5；method == "curl"
  - 论证:
    - **根因消除**：替换源 = fork release 资产（自产），校验 = 同 release 的 sha256sums（fork-release workflow 生成），链条闭环于本 fork 发版基础设施 ⇒ 不存在"外部脚本装官方版"的通道
    - **I_3**：步骤 7 在解压（8）/移动（10）之前，失败即退出且仅清理 staging ⇒ 现役文件零接触
    - **I_2** 由同一安装目录的互斥锁和逐文件 `rename` 保证。Windows 若无法恢复旧程序，下次升级会先尝试从 `.old` 恢复。主程序替换后若 `rg` 的替换失败，需要重跑升级以同步捆绑文件。
    - 自动更新和无参数手动命令在调用 `upgrade` 前比较版本。显式目标可以降级。
  - 成功后 `binDir` 中的 `fcode` 与 `rg` 来自同一版本。校验失败时现役文件不变。
  - 副作用论证: 写 = staging 目录、binDir 下被替换文件、Windows `.old`；网络 = 两个下载；无其他

### 5.4 `downloadToFile(url, dest)`（installation/index.ts 内部 helper）

- `Effect.acquireUseRelease` 管理 `Bun.FileSink`。每个块写入完成后更新 SHA-256，等待下一个块最多 60 秒。流中断、写入失败、空闲超时或纤程中断时，释放逻辑先等待 `writer.end()` 再删除不完整的文件，并保留原始错误。
- 成功路径严格检查 `writer.end()` 的结果，关闭失败时报告 `cannot close`、目标路径与底层原因。空文件也视为下载失败。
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
  5. 若 `compareVersion(parsed, current) <= 0` 或 `parsed.channel !== current.channel`，直接返回。
  6. `kind = getReleaseType(current, parsed)`。仅在 `config.autoupdate !== "notify" && kind === "patch"` 时自动安装，其余情况发 `UpdateAvailable`。未配置时沿用自动安装 patch 的默认行为。
  7. 资格成立 → `method === "curl"` 才执行 `Installation.upgrade`（`"unknown"` 是 truthy，原 `if (!method)` 拦不住它，会把 unknown 传进 upgrade 再静默吞掉——评审 P2-6b），否则走通知；成功发 `Updated` 事件，失败静默（下次启动重试）
- **分支覆盖**：关闭 / 不可解析 / 网络失败 / 相等 / 降级 / 基线 major / 基线 minor / notify 且 patch / 自动且 patch 全链。
- **正确性论证**：
  - 前置: 决策 1/8；I_1
  - 自动更新只会安装同渠道、严格更新的 patch 版本。基线 major 或 minor 变化时只提示。
  - 后置: 自动路径下无降级、无跨渠道、失败静默
  - 副作用论证: 事件发送 + 条件性 upgrade；无其他

### 5.7 `cli/cmd/upgrade.ts` — 手动入口

命令先确认安装方式支持自升级，再选择目标。
1. 指定 `target` 时跳过 `latest()`，直接用 `parseVersion` 校验原始目标。通过后去掉前导 v，允许降级或切换渠道。
2. 未指定目标时按当前渠道查询，当前版本不可解析时默认查询 stable。若当前版本可解析且渠道不符、版本相同或当前版本更新，则警告并退出。
3. 校验失败时报告 `unknown version format`，不下载。每条退出路径只显示一次 `Done`。

### 5.8 清理

- `POST /global/upgrade` 使用 `parseVersion` 校验目标，格式错误返回 HTTP 400。处理器在校验后去掉至多一个前导 v。成功返回 200 和规范化版本，实际升级失败返回 500。
- `Installation.info()` 与 `Info` 类型删除（2026-12-04，D-10：全仓无消费者、上游遗留死接口；恢复条件：需要 `/global/info` 类端点时从上游形状恢复并补错误通道）；`isLocal/isPreview/userAgent/USER_AGENT`、`ChildProcess`/`AppProcess` 导入与依赖同性质删除。
- `FORK_INSTALL.md` 删除 fmcode-1 标记作废的"关闭自动更新"段（原文已带删除线）。

## 6. 测试计划

- **单元（比较器，纯函数，重点覆盖）**：
  - 定向回归：issue 两个 semver 反例（`fmv2.2-beta.1 < fmv2.2`、`fmv9 < fmv10`）+ `fmv2 < fmv2.1` + 同 beta 号序 + 跨基线（1.18 < 1.19）
  - parseVersion 输入九类（§5.1.1 分支覆盖表），前导零、pr 后缀、缺 fmv 等负例 → undefined
  - **随机测试（fast-check 或手写种子循环）**：生成随机 ForkVersion 元组，验证性质——反对称（cmp(a,b) = -cmp(b,a)）、传递（cmp(a,b) 与 cmp(b,c) 一致 ⇒ cmp(a,c) 一致）、全序完全性（cmp 三态之一恒真）、正式性（stable(a) ∧ beta(b) ∧ 前四级相等 ⇒ cmp(a,b)=1）
- **单元（latest）**：mock HTTP——stable 走 `/releases/latest`；beta 按**文法**过滤（含一条 `prerelease=false` 但 tag 带 `-beta.k` 的历史形态条目，验证不被字段误杀）后取比较器最大（列表乱序放置验证不依赖排序）；beta 空集行为
- 升级测试使用临时目录和模拟 HTTP。检查摘要不符时现役程序字节不变、缺失文件时拒绝安装、成功时只替换 `bin/` 中的程序，且退出时清理 staging。Windows 文件替换需在对应平台验证。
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

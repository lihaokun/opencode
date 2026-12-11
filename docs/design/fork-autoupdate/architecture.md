# 架构 — fmcode 自动更新绑定本 fork 的 release

> feature：`fork-autoupdate`；子计划：`fork-1-release-autoupdate`。issue #65。上游调研见 `docs/research/fork-autoupdate-research.md`（六项决策 2026-10-26 经用户裁决：GitHub 单源、自写比较器、进程内替换、**不做 TTL 缓存**、beta 取比较器最大、手动允许降级）。实现前置 `fmcode-1-visible-rename` 已落地（`curl|unknown` 方法、`.fmcode/bin` 识别、`upgrade()` stub、`UpgradeNotSupportedError`）——本子计划用进程内替换替换掉那个 stub。（2026-11-11 注：改名子计划后经二次裁决定名 `fcode`，原 `fmcode-1-visible-rename` 即 `fcode-1-visible-rename`，`.fmcode/bin` 即 `.fcode/bin`，见 fcode-rename 调研 §1.3a。）

## 1. 范围

改：`upgrade()` 从 stub 变为进程内替换（下载 → 校验 → 原子替换）；`latest()` 从单端点变为双渠道；新增版本比较器与渠道判定；`cli/upgrade.ts` 恢复自动执行（在 `autoupdate` 允许时）。
不改：`method()`、`getReleaseType` 语义（基线提示）、事件类型（UpdateAvailable/Updated）、`cli/cmd/upgrade.ts` 的手动命令面（保留，走同一 upgrade）、任何持久化 state（**无缓存**——每次检查直查 GitHub，用户裁决）。

## 2. 核心流程

```
TUI 启动（cli/upgrade.ts，后台 fork）
  → autoupdate 关闭？ → 返回
  → channel = 渠道判定（parseVersion(InstallationVersion).channel）
      stable → "stable"；beta → "beta"；解析失败（本地/PR 构建）→ 不检查，返回
  → 渠道最新版（无缓存，每次直查）：
      stable：GET repos/lihaokun/opencode/releases/latest（天然排除 pre-release）
      beta：  GET repos/lihaokun/opencode/releases?per_page=100 → 过滤 draft==false ∧ tag 匹配 fork beta 文法（`-beta.<k>`）→ 比较器取最大（`prerelease` 字段只解码不过滤：历史条目可能缺它，2026-12-04 修订）
  → compareVersion(latest, current) <= 0 ？ → 返回（不降级、不重装）
  → kind = getReleaseType(current, latest)（基线域 major/minor/patch）
  → 自动安装资格 = autoupdate ≠ "notify"（未配置即自动装）∧ kind == patch
      否 → 发 UpdateAvailable，返回
      是 → upgrade(method, latest)：
        1. 资产名 fmcode-<os>-<arch>.<ext>（ext：win=zip，其余=tar.gz）
        2. 下载 release 资产（流上增量算 sha256）+ sha256sums.txt（同 release）
        3. sha256 校验 → 不符则中止（原二进制不动）
        3b. 临界区加锁 Flock("upgrade:<binDir>")（等待上限 60s）；staging = mkdtemp(<binDir>/.staging-)   ← 2026-12-04 修订 P1-6
        4. 解压到该 staging 目录
        5. staging/bin 内全部文件 rename 到 <binDir>/（资产内容实测为 bin/fmcode + bin/rg——整体替换，不做白名单挑选；package.json 不搬，D-8）；Windows：运行中 exe 先 rename 为 .old；新 exe 放入失败 → 一回滚 .old（D-4）
        6. 清理 staging（Effect.ensuring 兜底所有退出）；发 Updated 事件
        Windows 的 .old 由下一次升级开头清理（运行中的 exe 删不掉）
        任何一步失败 → 清理 staging，保留原二进制（Windows 主二进制由回滚保证；POSIX rg 窗口如实保留），静默（与现状 catch(() => {}) 一致）
```

## 3. 核心数据结构

```
数据结构：ForkVersion（解析产物，模块内）

字段：
  - baseline: { major: number; minor: number; patch: number } — 上游基线 semver
  - generation: number — 代际 N
  - ordinal: number — 序号 M（缺省 0）
  - channel: "stable" | "beta"
  - betaNumber: number — beta 号（stable 恒 0；`-beta.0` 是合法 beta，k 可为 0）

类型不变量：
  - channel == "beta" ⇔ 文法含 `-beta.<k>` 段（原稿写 `betaNumber > 0 ⇔ channel == "beta"`，被第一轮评审的 `-beta.0` 用例证伪：k=0 时 betaNumber 为 0 而 channel 仍是 beta；2026-12-04 修订）
  - 由 `v?<baseline>-fmv<N>[.<M>][-beta.<k>]` 严格文法解析；不匹配 → undefined（不可比较）

跨模块共享性：模块私有（installation/version-compare.ts）
```

```
数据结构：VersionComparison（compareVersion 返回值）

字段：-1 | 0 | 1 — a<b / a==b / a>b

比较律（全序，逐级先分即止）：
  baseline(major,minor,patch) → generation → ordinal → 正式性（stable > beta）→ betaNumber
跨模块共享性：模块私有
```

## 4. 模块划分与功能规约

### 4.1 `installation/version-compare.ts`（新：解析器 + 比较器）

```
模块名称：fork 版本解析与比较

功能描述：parseVersion(text) -> ForkVersion | undefined；compareVersion(a, b) -> -1|0|1（undefined 不可比）。

前置条件：输入为 release tag（可含前导 v）或 InstallationVersion。
后置条件：parseVersion 对 92 名单内的历史 tag 全部可解析；不匹配文法返回 undefined。
正确性论证要点（细化展开）：
  - 全序性：每一级都是全序（自然数 / 显式枚举），逐级字典序保持全序
  - 正式版 > 同名 beta：由"正式性"级在 betaNumber 级之前保证（fmv2.2 与 fmv2.2-beta.1 在 N、M 级相等，正式性级分出）
  - fmv9 < fmv10：generation 用数值比较（semver 会把 fmv 当 prerelease 字符串比较——这就是不用 semver 的原因）
```

### 4.2 `installation/index.ts`（改造：双渠道 + 进程内替换）

```
模块名称：安装与升级（替换 stub）

latest(channel: "stable" | "beta") -> Effect<string>：
  stable 走 /releases/latest；beta 走 /releases 列表过滤后比较器取最大。
  无缓存：每次调用直查（用户裁决；TUI 每次启动一次请求，远低于匿名限额 60/hr/IP）。

upgrade(method, target) -> Effect<void, UpgradeFailedError>：
  method != "curl" → UpgradeFailedError（unknown 不可自升级，与现状一致）
  流程见 §2 步骤 1-6；失败任一步保留原二进制并清理 staging。
```

### 4.3 `cli/upgrade.ts`（改造：渠道判定 + 恢复自动执行）

```
模块名称：自动更新入口

行为：渠道由当前版本解析唯一决定（I_4，无跨渠道配置项）；stable 用户查 stable、beta 用户查 beta；
比较器判严格更新才行动（I_1/I_5）；基线 major/minor 变化只提示不自动装（沿用 getReleaseType，G3）。
```

### 4.4 不改清单

- `method()`：`.fmcode/bin` / `.local/bin` → curl，其余 unknown（fmcode-1 已落）。
- `cli/cmd/upgrade.ts` 手动命令：继续调同一 `upgrade()`——stub 变实装后手动命令自动获得真升级能力；无参数时 `latest()` 取当前渠道。
- 事件 schema：UpdateAvailable / Updated（properties.version: string）不变。
- 任何持久化 state（无缓存，§1）。（2026-12-04 修订：`getReleaseType` 签名改为收已解析的 `ForkVersion`，语义不变；安装模块的 `userAgent()`/`info()` 等无消费者接口已删除——见细化 §5.8。）

## 5. 关键设计决策

1. **双渠道零交叉**（issue 已定，论证保留）：beta 之后发的正式版可能版本号更低（fmv2.1 vs fmv3-beta.17），跨渠道自动切换等于随机降级；换渠道 = 手动重装。
2. **beta 渠道取比较器最大而非列表第一条**：GitHub 按 created_at 排序，rebuild/re-tag 会让时间序与语义序背离。
3. **stable 渠道用 `/releases/latest`**：GitHub 端点语义天然排除 pre-release/draft，零过滤代码。
4. **不做 TTL 缓存**（用户裁决）：单机用户远碰不到 60/hr/IP 匿名限额，TUI 每启动一次检查一次即可；省掉 state 文件与失效逻辑。若未来限额成为问题，引入条件 = 用户量级 × 检查频率逼近限额，再补缓存。
5. **staging + 整体 rename**：资产解压出多个文件（fmcode、rg），非原子批量——先全部就位于 `<binDir>/.staging-XXXXXX/`（mkdtemp）再逐个 rename，失败窗口收敛到单次 rename 之间；顺序先 fmcode 后其余。整个临界区持有 `Flock("upgrade:<binDir>")`（2026-12-04 修订 P1-6：多进程并发升级曾共用固定目录名）。**不做文件白名单**：资产里有什么就替换什么（新增捆绑文件随升级自动到位），避免"白名单漏新文件"这类漂移。
6. **Windows 先改名再放新，失败一回滚**：运行中 exe 不可覆盖 → rename 为 `fmcode.exe.old` 后放入新文件；放入失败 → 改名回去（2026-12-04 修订 D-4：原决策「不为替换窗口做回滚」只论证了 POSIX 的可自愈窗口，Windows 上「主二进制消失 + 重跑删掉唯一备份」不可自愈）。**下次升级**开始时：若 live 存在则清理 `.old`（持有者已退出；失败不阻断）；若 live 不存在而 `.old` 存在则先恢复（启动自愈）。
7. **sha256 校验失败/下载失败 → 原二进制不动**：替换流程的任何前置失败都不触碰现役文件（fail-safe 优先于可用性）。
8. **自动禁降级、手动允许降级**（用户裁决）：自动路径只在 compareVersion(latest, current) == 1 时行动（I_1）；手动 `upgrade <target>` 是显式指令，允许任意可解析版本含降级与跨渠道——不代用户做主。两入口在细化分叉。

## 6. 架构正确性论证

### goal → 模块映射

- **G1 正式版只跟正式版，beta 只跟 beta** → §4.1 渠道判定（当前版本解析决定）+ §4.2 双端点
- **G2 绝不降级** → §4.1 比较器（自动路径严格大于才行动）+ §2 流程顺序
- **G3 基线 major/minor 变化只提示** → §4.3 沿用 getReleaseType
- **G4 升级过程任何失败保留原二进制** → §4.2 校验先行 + staging + rename 原子性
- **G5 替换后捆绑文件（fmcode/rg）版本一致** → 同 release 资产整体替换（staging 同源解压、无白名单；package.json 自 2026-12-04 起不搬入）
- **G6 匿名限额不被耗尽** → 每次启动至多 1-2 个请求（stable 1 个；beta 1 个列表），远低于 60/hr/IP；无缓存（用户裁决）

### 关键假设

- H1: fork release 资产含 `fmcode-<os>-<arch>.<ext>` 与 `sha256sums.txt`，且 sha256sums 条目名与资产名一致（fork-release.yml 现行格式）
- H2: `dirname(process.execPath)` 可写（curl 安装语义；不可写时 upgrade 失败并保留原样，报 UpgradeFailedError）
- H3: GitHub API 可达；网络失败沿"静默返回"路径（与现状 catch(() => {}) 一致，不影响使用）
- H4: sha256sums.txt 格式为 `<hex>  <filename>` 两空格分隔（coreutils sha256sum -c 兼容形态）
- H5: beta 渠道 per_page=100 内必有最新 beta（发版频率 << 100/页）。引入条件：release 总数 ≥ 80 时加 `page=` 循环（D-9，2026-12-04；阈值写在 `installation/index.ts` 的 `latestBeta` 注释里）

### 模块级 invariant

- I_1: 自动升级路径只在 compareVersion(latest, current) == 1 时执行替换——维护方：cli/upgrade.ts 单点；preservation：upgrade() 本身不比较（手动语义），自动调用方负责守卫
- I_2: 替换序列中现役二进制要么是旧版要么是新版，不存在中间损坏态——维护方：staging + rename + Flock 串行化；preservation：rename 同目录原子（POSIX）/ 先改名后放新、失败一回滚（Windows）
- I_3: sha256 不符 ⇒ 替换零步执行——维护方：校验先于解压/移动的流程顺序（摘要在下载流上增量计算，输入即落盘字节——§5.4 每次写被 await）
- I_4: 渠道永不交叉——维护方：渠道由当前版本唯一决定，无配置覆盖
- I_5: 自动路径绝不降级——维护方：cli/upgrade.ts 调用方守卫（I_1 同源）；手动路径不受此限（决策 8）

## 7. 迁移/兼容

- fmcode-1 的 `UpgradeNotSupportedError` 类型由本子计划删除（upgrade 恢复 `UpgradeFailedError` 真实错误通道）——TUI 侧对升级失败的展示走 err.message，无 schema 变更；httpapi `global.upgrade` 的 500 语义保留（真失败仍 500）。
- release note 的"关闭自动更新"建议与 FORK_INSTALL.md 对应段落移除（本子计划落地后自动更新安全）。
- 每次启动 1-2 个 GitHub 请求：TUI 启动延迟敏感——检查在后台 fork 中执行（现状不变），失败静默（现状 catch(() => {}) 不变）。
